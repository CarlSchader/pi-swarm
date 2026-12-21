import assert from "node:assert/strict";
import {
  chmodSync, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { SessionManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Swarm } from "../src/engine.ts";
import { remember, verifyResume } from "../src/resume.ts";
import { journal, journalTag, restoreBoard } from "../src/swarm-history.ts";
import type { State } from "../src/types.ts";

function board() {
  const state = Swarm.initial("private project goal", "local/test");
  state.members.push({ name: "api", role: "worker", model: "local/test", brief: "check api", state: "waiting",
    owner: "coordinator", workspace: "branch", channels: ["build"], wait: { since: 0, mentions_only: false } });
  state.channels = [{ name: "build", topic: "CI", creator: "api" }];
  state.posts.push({ id: 1, from: "api", time: 1, text: "@coordinator [done] tested", to: ["coordinator"], channel: "build" });
  state.pendingPosts = { coordinator: [1] };
  return state;
}

function context(manager: SessionManager, trusted = true) {
  return { sessionManager: manager, cwd: manager.getCwd(), isProjectTrusted: () => trusted,
    mode: "rpc", hasUI: false } as unknown as ExtensionContext;
}

function writer(manager: SessionManager, restored?: State) {
  const pi = { appendEntry: (tag, data) => { manager.appendCustomEntry(tag, data); } } as ExtensionAPI;
  return journal(pi, restored);
}

function sandbox(t: TestContext) {
  const old = process.env;
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-swarm-resume-")));
  const agent = join(root, "agent"), cwd = join(root, "project"), sessions = join(root, "sessions");
  const stateHome = join(root, "state");
  process.env = { ...old, PI_CODING_AGENT_DIR: agent, XDG_STATE_HOME: stateHome };
  t.after(() => {
    process.env = old;
    rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(cwd);
  return { agent, cwd, sessions, stage: join(stateHome, "agent-session-sync", "stage", "pi") };
}

function fixture(t: TestContext) {
  const { agent, cwd, sessions } = sandbox(t);
  const manager = SessionManager.create(cwd, sessions);
  const file = manager.getSessionFile()!;
  const ctx = context(manager);
  const state = board();
  const save = writer(manager);
  const append = () => { if (save(state)) remember(ctx, state); };
  append(); // Pi has not yet flushed this session to disk.
  assert.ok(!existsSync(file) && !existsSync(agent));
  manager.appendMessage({ role: "user", content: "test", timestamp: 1 });
  state.done = true;
  append();
  const receiptDir = join(agent, "swarm");
  return { agent, cwd, sessions, manager, file, ctx, state, append, receiptDir };
}

test("continuation journals only new deltas, including channel changes and the terminal flag", () => {
  const manager = SessionManager.inMemory();
  const ctx = context(manager);
  const state = board();
  writer(manager)(state);
  const restored = restoreBoard(ctx)!;
  const save = writer(manager, restored);
  assert.equal(save(restored), false);
  const api = restored.members.find(m => m.name === "api")!;
  api.channels!.length = 0;
  api.wait!.mentions_only = true;
  restored.channels![0].archived = true;
  restored.pendingPosts = {};
  restored.posts.push({ id: 2, time: 2, from: "coordinator", text: "[done] checked", to: [] });
  restored.done = true;
  assert.deepEqual(restoreBoard(ctx), state, "editing a resumed board must not mutate earlier frames");
  assert.equal(save(restored), true);
  const entry = manager.getLeafEntry();
  assert.ok(entry?.type === "custom");
  const data = entry.data as State & { offset: number; pendingDelta: object };
  assert.equal(data.goal, undefined);
  assert.equal(data.offset, 1);
  assert.deepEqual(data.posts, restored.posts.slice(1));
  assert.deepEqual(data.members, [api]);
  assert.deepEqual(data.pendingDelta, { coordinator: null });
  assert.deepEqual(restoreBoard(ctx), restored);
  restored.channels!.push({ name: "docs", creator: "coordinator" });
  assert.equal(save(restored), true);
  restored.stopped = true;
  assert.equal(save(restored), true);
  assert.equal(manager.getEntries().length, 4);
  assert.deepEqual(restoreBoard(ctx), restored);
});

test("a failed continuation append is retried from the same offset", () => {
  const manager = SessionManager.inMemory();
  const state = board();
  writer(manager)(state);
  let fail = true;
  const save = journal({ appendEntry(tag, data) {
    if (fail) throw new Error("disk full");
    manager.appendCustomEntry(tag, data);
  } } as ExtensionAPI, state);
  state.posts.push({ id: 2, time: 2, from: "api", text: "new", to: [] });
  state.channels![0].archived = true;
  assert.throws(() => save(state), /disk full/);
  fail = false;
  save(state);
  assert.deepEqual(restoreBoard(context(manager)), state);
});

test("malformed nested fields are rejected before a snapshot reaches the UI", () => {
  for (const patch of [{ owner: "../escape" }, { channels: "build" }, { channels: [1] }, { workspace: "invalid" },
    { wait: null }, { wait: [] }, { wait: { since: -1 } }, { wait: { mentions_only: "true" } }]) {
    const manager = SessionManager.inMemory();
    const state = board();
    Object.assign(state.members.at(-1)!, patch);
    writer(manager)(state);
    assert.equal(restoreBoard(context(manager)), undefined);
  }
  for (const patch of [{ channels: [null] }, { channels: [{ name: "build", creator: "api", topic: {} }] },
    { channels: [{ name: "build", creator: "api", archived: 1 }] }, { stopped: "false" },
    { posts: [{ ...board().posts[0], channel: {} }] }, { cursors: { api: -1 } }]) {
    const manager = SessionManager.inMemory();
    manager.appendCustomEntry(journalTag, { ...board(), offset: 0, ...patch });
    assert.equal(restoreBoard(context(manager)), undefined);
  }
});

test("real Pi saved session verifies after reload, ordinary chat, continuation and another reload", t => {
  const { manager, file, state, receiptDir } = fixture(t);
  manager.appendMessage({ role: "user", content: "not a swarm turn", timestamp: 2 });
  const reopened = SessionManager.open(file);
  const ctx = context(reopened);
  const restored = restoreBoard(ctx)!;
  assert.deepEqual(restored, state);
  const before = readFileSync(file);
  verifyResume(ctx, restored);
  assert.deepEqual(readFileSync(file), before);
  const save = writer(reopened, restored);
  assert.equal(save(restored), false);
  restored.done = false;
  restored.members.at(-1)!.state = "working";
  save(restored);
  remember(ctx, restored);
  const next = context(SessionManager.open(file));
  const interrupted = restoreBoard(next)!;
  assert.equal(interrupted.members.at(-1)!.state, "paused");
  verifyResume(next, interrupted);
  const receipts = readdirSync(receiptDir);
  assert.equal(receipts.length, 1);
  const receipt = join(receiptDir, receipts[0]);
  assert.ok(statSync(receipt).size <= 128);
  assert.doesNotMatch(readFileSync(receipt, "utf8"), /project goal|coordinator|tested/);
  if (process.platform !== "win32") assert.equal(statSync(receipt).mode & 0o777, 0o600);
});

test("soft-done recovery pauses interrupted workers for model retry or a private correction before replay", async t => {
  const { file, state, append } = fixture(t);
  const api = state.members.at(-1)!;
  delete api.wait;
  api.state = state.members[0].state = "working";
  state.posts.push({ id: 2, time: 2, from: "coordinator", text: "@api retry assignment", to: ["api"] },
    { id: 3, time: 3, from: "coordinator", text: "[done] summary", to: [] });
  state.pendingPosts = { api: [2] };
  append();
  for (const action of ["model", "direct"]) {
    const ctx = context(SessionManager.open(file));
    const restored = restoreBoard(ctx)!;
    assert.equal(restored.done, true);
    assert.equal(restored.members[0].state, "waiting");
    assert.equal(restored.members.at(-1)!.state, "paused");
    verifyResume(ctx, restored);
    const prompts: string[] = [];
    const swarm = new Swarm(restored, {
      async run(_member, prompt) { prompts.push(prompt); return undefined; },
      changed() {}, wake() {}, notify() {},
    });
    t.after(() => swarm.dispose());
    await setImmediate();
    assert.deepEqual(prompts, []);
    if (action === "model") swarm.model("api", "local/retry");
    else swarm.direct("api", "private correction");
    await setImmediate();
    assert.equal(prompts.length, action === "model" ? 1 : 2);
    if (action === "direct") assert.match(prompts[0], /private correction/);
    assert.match(prompts.at(-1)!, /retry assignment/);
  }
  state.stopped = true;
  append();
  assert.equal(restoreBoard(context(SessionManager.open(file)))!.members.at(-1)!.state, "waiting");
});

test("recover journals a waiting roster even when an old stopped frame masked in-flight work", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { file, state, append } = fixture(t);
  state.members.push({ name: "busy", role: "worker", state: "working", model: "local/test", brief: "Interrupted" });
  state.members[0].progress = "stopped";
  state.posts.push({ id: 2, time: 2, from: "coordinator", text: "@api cancelled", to: ["api"] },
    { id: 3, time: 3, from: "coordinator", text: "stale context", to: [] });
  state.pendingPosts!.api = [2];
  state.stopped = true;
  append();

  const manager = SessionManager.open(file);
  const ctx = context(manager);
  const saved = restoreBoard(ctx)!;
  assert.equal(saved.members.at(-1)!.state, "waiting");
  const stage = verifyResume(ctx, saved, "recover");
  assert.ok(stage);
  const save = writer(manager, saved);
  const prompts: string[] = [], wakes: string[] = [];
  const swarm = new Swarm(saved, {
    async run(_m, prompt) { prompts.push(prompt); return undefined; },
    wake(text) { wakes.push(text); }, changed() {}, notify() {},
  });
  t.after(() => swarm.dispose());
  swarm.recover();
  assert.equal(saved.members[0].progress, undefined);
  assert.equal(saved.members.find(m => m.name === "api")!.wait, undefined);
  assert.deepEqual(saved.posts, state.posts);
  assert.deepEqual(saved.pendingPosts, {});
  assert.ok(save(saved, stage)); // Simulate interruption between the journal append and final receipt.
  const entry = manager.getLeafEntry();
  assert.ok(entry?.type === "custom");
  const delta = entry.data as State & { offset: number; pendingDelta: object };
  assert.equal(delta.goal, undefined);
  assert.equal(delta.offset, 3);
  assert.deepEqual(delta.posts, []);
  assert.deepEqual(delta.pendingDelta, { coordinator: null, api: null });
  assert.equal(delta.stopped, false);
  assert.equal(delta.done, false);

  // A staged receipt only authorizes this one delta, not an edit or a subsequent valid frame.
  const interrupted = readFileSync(file);
  assert.throws(() => verifyResume(context(manager, false), saved), /trusted project/);
  const tampered = SessionManager.open(file);
  const frame = tampered.getLeafEntry();
  assert.ok(frame?.type === "custom");
  (frame.data as State).members.at(-1)!.brief = "changed";
  const altered = context(tampered);
  assert.throws(() => verifyResume(altered, restoreBoard(altered)!), /Cannot verify/);
  const extra = structuredClone(saved);
  extra.title = "another frame";
  save(extra);
  assert.throws(() => verifyResume(ctx, extra), /Cannot verify/);
  writeFileSync(file, interrupted);
  const next = context(SessionManager.open(file));
  assert.deepEqual(restoreBoard(next), saved);
  verifyResume(next, saved);

  t.mock.timers.tick(240_000);
  await setImmediate();
  assert.deepEqual([prompts, wakes], [[], []]);
  swarm.direct("api", "fresh DM");
  await setImmediate();
  swarm.board("api").wait!({ since: 0, mentions_only: false });
  swarm.board("api").post("@coordinator fresh report");
  await setImmediate();
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /fresh DM/);
  assert.equal(wakes.length, 1);
  assert.match(wakes[0], /fresh report/);
  assert.doesNotMatch([...prompts, ...wakes].join(""), /cancelled|stale context|tested/);
});

test("trusted RPC reloads can continue repeatedly without keeping a State instance or creating UI", t => {
  const { manager, file } = fixture(t);
  for (const reload of [false, false, true]) {
    const session = reload ? SessionManager.open(file) : manager;
    const ctx = context(session);
    const snapshot = restoreBoard(ctx)!;
    verifyResume(ctx, snapshot);
    const live = structuredClone(snapshot);
    const save = writer(session, live);
    live.title += "!";
    assert.ok(save(live));
    remember(ctx, live);
    verifyResume(context(session), restoreBoard(ctx)!);
  }
  const reopened = context(SessionManager.open(file));
  const latest = restoreBoard(reopened)!;
  assert.match(latest.title, /!!!$/);
  verifyResume(reopened, latest);
});

test("ephemeral, untrusted, imported and older sessions never acquire trust from restore", t => {
  const { file, agent, cwd } = fixture(t);
  const manager = SessionManager.inMemory(cwd);
  const state = board();
  writer(manager)(state);
  for (const ctx of [context(manager), { sessionManager: {}, isProjectTrusted: () => true } as ExtensionContext]) {
    remember(ctx, state);
    assert.throws(() => verifyResume(ctx, state), /saved Pi session/);
  }
  rmSync(agent, { recursive: true });
  const original = SessionManager.open(file);
  const passive = restoreBoard(context(original))!;
  remember(context(original, false), passive);
  assert.throws(() => verifyResume(context(original, false), passive), /trusted project/);
  assert.throws(() => verifyResume(context(original), passive), /original saved Pi session/);
  assert.ok(!existsSync(agent));
});

test("recovery needs a hard stop and the current proof for the original trusted session and branch", t => {
  const { ctx, manager, state, append, cwd, sessions, file, receiptDir } = fixture(t);
  assert.throws(() => verifyResume(ctx, state, "recover"), /not stopped.*\/swarm resume/);
  state.stopped = true;
  append();
  const recover = (session: SessionManager) => verifyResume(context(session), state, "recover");
  const stop = manager.getLeafId()!;
  assert.throws(() => verifyResume(ctx, state), /stopped.*\/swarm recover/);
  assert.throws(() => verifyResume(context(manager, false), state, "recover"), /trusted project/);
  assert.throws(() => recover(SessionManager.inMemory(cwd)), /saved Pi session/);
  const copy = join(sessions, "import.jsonl");
  copyFileSync(file, copy);
  for (const other of [SessionManager.open(copy), SessionManager.forkFrom(file, cwd, sessions)]) {
    assert.deepEqual(restoreBoard(context(other)), state);
    assert.throws(() => recover(other), /Cannot verify/);
  }
  manager.appendMessage({ role: "user", content: "ordinary chat", timestamp: 2 });
  recover(manager);
  manager.branch(stop); // Same stopped snapshot and receipt; not the latest branch.
  assert.throws(() => recover(manager), /Cannot verify/);
  const latest = SessionManager.open(file);
  recover(latest);
  const receipt = join(receiptDir, readdirSync(receiptDir)[0]);
  writeFileSync(receipt, "invalid");
  assert.throws(() => recover(latest), /Cannot verify/);
  unlinkSync(receipt);
  assert.throws(() => recover(latest), /Cannot verify/);
  assert.ok(!existsSync(receipt));
});

test("copies, forks, replaced files, changed session IDs and different projects cannot reconnect", t => {
  const { manager, ctx, file, cwd, sessions, state } = fixture(t);
  const copy = join(sessions, "copy.jsonl");
  copyFileSync(file, copy);
  for (const other of [SessionManager.open(copy), SessionManager.forkFrom(file, cwd, sessions), SessionManager.open(file, sessions, sessions)]) {
    const next = context(other);
    assert.deepEqual(restoreBoard(next), state);
    assert.throws(() => verifyResume(next, state), /original/);
  }
  t.mock.method(manager, "getSessionId", () => "not-original");
  assert.throws(() => verifyResume(ctx, state), /original/);
  t.mock.restoreAll();
  verifyResume(ctx, state);
  renameSync(copy, file);
  assert.throws(() => verifyResume(ctx, state), /original/);
});

test("local proof rejects stale branches, a replaced board, edits to earlier frames and stale UI objects", t => {
  const { manager, file, ctx, state, append } = fixture(t);
  const snapshot = restoreBoard(ctx)!;
  snapshot.members.at(-1)!.readOnly = false;
  assert.throws(() => verifyResume(ctx, snapshot), /original/);
  const original = readFileSync(file, "utf8");
  writeFileSync(file, original.replace("check api", "edit files"));
  const tampered = context(SessionManager.open(file));
  assert.throws(() => verifyResume(tampered, restoreBoard(tampered)!), /original/);
  writeFileSync(file, original);
  const previous = manager.getLeafId()!;
  state.stopped = true;
  append();
  assert.throws(() => verifyResume(ctx, restoreBoard(ctx)!), /stopped/);
  manager.branch(previous);
  assert.throws(() => verifyResume(ctx, restoreBoard(ctx)!), /original/);
  writeFileSync(file, original); // even removing the newer branch from the file cannot revive it
  const rewound = context(SessionManager.open(file));
  assert.throws(() => verifyResume(rewound, restoreBoard(rewound)!), /original/);
  const replacement = board();
  writer(manager)(replacement);
  remember(ctx, replacement);
  verifyResume(ctx, restoreBoard(ctx)!);
  assert.throws(() => verifyResume(rewound, restoreBoard(rewound)!), /original/);
});

test("agent-session-sync can stage and unstage the original session across saves and reloads", { skip: process.platform === "win32" }, t => {
  const { cwd, stage } = sandbox(t);
  const manager = SessionManager.create(cwd);
  manager.appendMessage({ role: "user", content: "test", timestamp: 1 });
  const file = manager.getSessionFile()!;
  const backup = join(stage, basename(dirname(file)), basename(file));
  mkdirSync(dirname(backup), { recursive: true, mode: 0o700 });
  linkSync(file, backup);
  const state = board();
  const save = writer(manager);
  const ctx = context(manager);
  save(state);
  remember(ctx, state);
  const reload = () => {
    const opened = context(SessionManager.open(file));
    const restored = restoreBoard(opened)!;
    assert.deepEqual(restored, state);
    verifyResume(opened, restored);
  };
  reload();
  assert.throws(() => verifyResume(context(SessionManager.open(backup)), state), /original/);
  unlinkSync(backup);
  reload();
  state.title = "before backup";
  save(state);
  remember(ctx, state);
  linkSync(file, backup);
  reload();
  state.title = "after backup";
  save(state);
  remember(ctx, state);
  reload();
});

test("only a single matching hard link in the private sync stage is allowed", { skip: process.platform === "win32" }, t => {
  const { cwd, stage } = sandbox(t);
  const manager = SessionManager.create(cwd);
  manager.appendMessage({ role: "user", content: "test", timestamp: 1 });
  const file = manager.getSessionFile()!;
  const state = board();
  writer(manager)(state);
  const ctx = context(manager);
  remember(ctx, state);
  const backup = join(stage, basename(dirname(file)), basename(file));
  const extra = `${file}.link`;
  const reject = () => assert.throws(() => verifyResume(ctx, state), /original/);
  linkSync(file, extra);
  reject();
  mkdirSync(dirname(backup), { recursive: true, mode: 0o700 });
  copyFileSync(file, backup);
  reject();
  unlinkSync(backup);
  symlinkSync(file, backup);
  reject();
  unlinkSync(backup);
  linkSync(file, backup);
  reject(); // three names
  unlinkSync(extra);
  verifyResume(ctx, state);
  chmodSync(stage, 0o777);
  reject();
  chmodSync(stage, 0o700);
  renameSync(dirname(backup), `${dirname(backup)}-moved`);
  symlinkSync(`${dirname(backup)}-moved`, dirname(backup));
  reject();
});

test("symlink and hardlink substitution cannot redirect a receipt or session", { skip: process.platform === "win32" }, t => {
  const { file, ctx, state, append, receiptDir } = fixture(t);
  const receipt = join(receiptDir, readdirSync(receiptDir)[0]);
  for (const path of [file, receipt, receiptDir]) {
    renameSync(path, `${path}-moved`);
    symlinkSync(`${path}-moved`, path);
    assert.throws(() => verifyResume(ctx, state), /original/);
    unlinkSync(path);
    renameSync(`${path}-moved`, path);
    verifyResume(ctx, state);
  }
  linkSync(file, `${file}.link`);
  assert.throws(() => verifyResume(ctx, state), /original/);
  unlinkSync(`${file}.link`);
  linkSync(receipt, `${receipt}.link`);
  assert.throws(() => verifyResume(ctx, state), /original/);
  unlinkSync(`${receipt}.link`);
  const data = readFileSync(receipt);
  renameSync(receipt, `${receipt}-moved`);
  symlinkSync(`${receipt}-moved`, receipt);
  state.title = "new title";
  assert.throws(append, /Unsafe/);
  assert.deepEqual(readFileSync(receipt), data);
});
