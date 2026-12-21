import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { SessionManager, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Value } from "typebox/value";
import { Swarm } from "../src/engine.ts";
import { manageSchema } from "../src/schemas.ts";
import type { BoardTools, Member } from "../src/types.ts";
import type { UsageRecord } from "../src/worker-rpc.ts";
import { capturePolicy, Workers } from "../src/workers.ts";

const worker: Member = { name: "api", role: "worker", state: "working", model: "faux/first", brief: "Check API" };
const board: BoardTools = { post: () => "posted", read: () => "no posts", status: () => "current roster", manage: async () => "ok" };
const publicTools = ["post_board", "post_message", "read_board", "status", "swarm", "swarm_wait"];

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "pi-swarm-workers-"));
  const cwd = join(root, "project");
  const agent = join(root, "agent");
  mkdirSync(cwd);
  mkdirSync(agent);
  const settings = JSON.stringify({ extensions: [resolve("test/fixtures/worker-provider.ts")], retry: { baseDelayMs: 5 } });
  writeFileSync(join(agent, "settings.json"), settings);
  const old = process.env;
  process.env = { ...old, PI_OFFLINE: "1", PI_CODING_AGENT_DIR: agent, PI_SWARM_PI: resolve("node_modules/.bin/pi") };
  const controller = new AbortController();
  const notifications: string[] = [];
  const usage: UsageRecord[] = [];
  const ctx = {
    cwd, mode: "tui", hasUI: true, thinkingLevel: "high", isProjectTrusted: () => false,
    scopedModels: [], modelRegistry: { getAvailable: () => ["first", "family/second"].map(id => ({ provider: "faux", id })) },
    ui: { notify: (message: string) => notifications.push(message) },
  } as unknown as ExtensionContext;
  const id = randomUUID();
  const options = { id, policy: capturePolicy(ctx), tools: ["read", "edit", "bash", "Agent", "codemode", "swarm"],
    changed: () => {}, usage: (item: UsageRecord) => usage.push(item) };
  const workers = new Workers(ctx, options);
  t.after(async () => {
    await workers.dispose();
    process.env = old;
    rmSync(root, { recursive: true, force: true });
  });
  return { workers, options, ctx, agent, settings, cwd, usage, notifications, controller, signal: controller.signal };
}

test("shared management schema accepts both spellings, never caller identity or session paths", () => {
  for (const spec of [
    { action: "add", name: "qa", count: 2, isolated: true, readOnly: true, forkFrom: "@api" },
    { action: "add", name: "qa", n: 2, workspace: "branch", channels: ["team"], fork: "coordinator" },
    { action: "channel", op: "create", channel: "team", topic: "Tests" },
    { action: "model", target: "qa" }, { action: "kill", all: true },
  ]) assert.ok(Value.Check(manageSchema, spec));
  for (const spec of [{ actor: "api" }, { owner: "coordinator" }, { fork: "/tmp/session" }, { forkFrom: "../api" },
    { workspace: "invalid" }, { n: 0 }, { count: 1.5 }]) assert.ok(!Value.Check(manageSchema, { action: "add", ...spec }));
  assert.ok(!Value.Check(manageSchema, {}));
});

test("Pi RPC executes synchronous board tools, parks without another turn and accounts only new usage", async t => {
  const { workers, usage, signal, options, ctx } = setup(t);
  const calls: unknown[] = [];
  const final = await workers.run(worker, "board", signal, {
    read(after, limit) { calls.push([after, limit]); return "post five"; },
    status() { calls.push("status"); throw new Error("test board failure"); },
    post(text, progress) { calls.push([text, progress]); return "posted #6"; },
  });
  assert.deepEqual(calls, [[4, 3], "status", ["@coordinator @check ready 🐝\u2028ok", "review"]]);
  assert.equal(final, undefined);
  assert.equal(usage.length, 2);
  assert.ok(usage.every(item => item.provider === "faux" && item.model === "first" && item.usage.totalTokens > 0));
  assert.equal(workers.pending(), 0);
  const lines = workers.transcript("api");
  assert.match(lines.join("\n"), /post five[\s\S]*test board failure[\s\S]*posted #6[\s\S]*swarm_wait/);
  assert.doesNotMatch(lines.join("\n"), /PRIVATE REASONING|You are @api/);
  await workers.dispose();
  const restored = new Workers(ctx, options);
  t.after(() => restored.dispose());
  assert.deepEqual(restored.transcript("api"), lines);
  const result = JSON.parse((await restored.run({ ...worker, model: "faux/family/second" }, "resume", signal, board))!);
  assert.equal(result.model, "family/second");
  assert.equal(result.requests.length, 2);
  assert.match(result.requests[0], /board/);
  assert.equal(usage.length, 3);
});

test("a public report followed by wait parks in one Pi turn, but a failed report still gets feedback", async t => {
  const { workers, signal, usage } = setup(t);
  const calls: unknown[] = [];
  const tools: BoardTools = {
    ...board,
    post(text, progress, channel) { calls.push([text, progress, channel]); return "posted"; },
    wait(spec) { calls.push(spec); return "parked"; },
  };
  const helper = { ...worker, owner: "api", name: "check", channels: ["checks"] };
  assert.equal(await workers.run(helper, "report", signal, tools), undefined);
  assert.deepEqual(calls, [["@api [done] verified", "checked", "checks"], { since: 7, mentions_only: false }]);
  assert.equal(usage.length, 1);
  const logs = workers.transcript("check").join("\n");
  assert.match(logs, /Public brief from @api/);
  assert.match(logs, /Subscribed channels.*checks/);
  assert.match(logs, /swarm_wait returned: Wait requested/);
  calls.length = 0;
  const failed = await workers.run(helper, "report", signal, {
    ...tools, post() { throw new Error("archived channel"); },
  });
  assert.equal(failed, "follow-up after failed report");
  assert.deepEqual(calls, [], "a continued turn must not register its earlier wait");
  assert.equal(usage.length, 3);
  assert.match(workers.transcript("check").join("\n"), /context only, do not repeat completed work[\s\S]*archived channel/);
});

test("failed post + wait still delivers the subsequent plain-text answer to the coordinator", { timeout: 8_000 }, async t => {
  const { workers } = setup(t);
  const state = Swarm.initial("check", worker.model);
  let settled!: () => void;
  const done = new Promise<void>(resolve => { settled = resolve; });
  const swarm = new Swarm(state, {
    run: (member, _prompt, signal, tools) => workers.run(member, "report", signal, {
      ...tools, post() { throw new Error("archived channel"); },
    }),
    changed: () => { if (state.members.some(m => m.name === worker.name && m.state !== "working")) settled(); },
    wake() {}, notify() {},
  });
  t.after(() => swarm.dispose());
  swarm.add({ name: worker.name, brief: worker.brief });
  await done;
  assert.equal(state.members.find(m => m.name === worker.name)?.wait, undefined);
  assert.equal(state.posts.at(-1)?.text, "@coordinator follow-up after failed report");
});

test("Pi forwards rich board queries and asynchronous helper actions to the caller-bound board", async t => {
  const { workers, signal, usage } = setup(t);
  const calls: unknown[] = [];
  await workers.run(worker, "manage", signal, {
    ...board,
    query(spec) { calls.push(spec); return "#3 checks"; },
    async manage(input) {
      calls.push(input);
      if (input.action === "kill") throw new Error("Not your helper");
      return "managed";
    },
    wait(spec) { calls.push(spec); return "parked"; },
  });
  assert.deepEqual(calls, [
    { since: 2, limit: 5, seqs: [3, 5], status: true, channel: "checks" },
    { action: "add", name: "review", n: 2, brief: "check", fork: "api", workspace: "branch", channels: ["checks"] },
    { action: "channel", op: "subscribe", channel: "checks" },
    { action: "kill", target: "peer" },
    { mentions_only: true },
  ]);
  const logs = workers.transcript("api").join("\n");
  assert.match(logs, /#3 checks[\s\S]*managed[\s\S]*Not your helper/);
  assert.equal(logs.match(/Coordinator-only action/g)?.length, 2);
  assert.equal(usage.length, 2);
});

test("RPC rejects identity injection and parameters mutated after Pi validation", async t => {
  const { workers, signal } = setup(t);
  let calls = 0;
  const invalid = () => { calls++; return "unexpected"; };
  await workers.run(worker, "invalid", signal, {
    ...board, post: invalid, query: invalid, wait: invalid, manage: async () => invalid(),
  });
  assert.equal(calls, 0);
  assert.equal(workers.transcript("api").join("\n").match(/Invalid swarm board request/g)?.length, 4);
});

test("removing a worker does not wait for or send late management replies", { timeout: 8_000 }, async t => {
  const { workers, signal, usage } = setup(t);
  let start!: () => void, reject!: (error: Error) => void;
  const started = new Promise<void>(resolve => { start = resolve; });
  const late = new Promise<string>((_, fail) => { reject = fail; });
  const run = workers.run(worker, "delegate", signal, { ...board, manage() { start(); return late; } });
  await Promise.race([started, run.then(() => assert.fail("did not wait for management"))]);
  const stopped = assert.rejects(run, /abort/i);
  await workers.remove(worker.name);
  await stopped;
  reject(new Error("late management response"));
  assert.equal(usage.length, 1);
  assert.doesNotMatch(workers.transcript(worker.name).join("\n"), /delegated|late management response/);
});

test("a helper launched via the board cannot shed its parent's read-only or isolated workspace limits", async t => {
  const { workers, signal, cwd } = setup(t);
  execFileSync("git", ["init", "-q"], { cwd });
  writeFileSync(join(cwd, "tracked"), "project");
  execFileSync("git", ["add", "tracked"], { cwd });
  const parent = { ...worker, readOnly: true, workspace: "branch" as const };
  const owner = JSON.parse((await workers.run(parent, "inspect", signal, board))!);
  let child: { cwd: string; tools: string[] } | undefined;
  const result = await workers.run(parent, "delegate", signal, { ...board, async manage(input) {
    const helper = { ...worker, owner: worker.name, name: input.name!, brief: input.brief!,
      workspace: input.workspace, readOnly: input.readOnly };
    child = JSON.parse((await workers.run(helper, "inspect", signal, board))!);
    return "added";
  } });
  assert.equal(result, "delegated");
  assert.ok(child);
  assert.deepEqual(owner.tools, [...publicTools, "read"].sort());
  assert.deepEqual(child.tools, owner.tools);
  assert.notEqual(owner.cwd, cwd);
  assert.notEqual(child.cwd, cwd);
  assert.notEqual(child.cwd, owner.cwd);
  assert.equal(execFileSync("git", ["rev-parse", "--git-common-dir"], { cwd: child.cwd, encoding: "utf8" }).trim(), ".git");
  assert.equal(readFileSync(join(child.cwd, "tracked"), "utf8"), "project");
});

test("only the coordinator can fork its saved active Pi context; worker wakes never refork it", async t => {
  const { workers, options, ctx, cwd, agent, signal, usage } = setup(t);
  const child = { ...worker, forkFrom: "coordinator", readOnly: true };
  const unsaved = { ...child, name: "unsaved" };
  await assert.rejects(workers.run(unsaved, "inspect", signal, board), /saved Pi conversation/);
  const sm = SessionManager.create(cwd, join(agent, "sessions"));
  const user = (content: string) => sm.appendMessage({ role: "user", content, timestamp: Date.now() });
  const base = user("draft to replace");
  user("abandoned branch");
  sm.branch(base);
  sm.appendContextEdit(base, { content: "selected conversation" });
  sm.appendMessage({ role: "bashExecution", command: "hidden command", output: "hidden output", exitCode: 0, cancelled: false,
    truncated: false, excludeFromContext: true, timestamp: Date.now() });
  sm.appendCustomEntry("unrelated", "extension data");
  sm.appendCustomMessageEntry("visible", "current task", true, { secret: "private details" });
  const source = sm.getSessionFile()!;
  const original = readFileSync(source, "utf8");
  const live = new Workers({ ...ctx, sessionManager: sm }, options);
  t.after(() => live.dispose());
  await assert.rejects(live.run(unsaved, "retry", signal, board), /fresh fork/);
  await assert.rejects(live.run({ ...child, owner: "peer" }, "inspect", signal, board), /cannot fork/);
  await assert.rejects(live.run({ ...child, forkFrom: source }, "inspect", signal, board), /Invalid worker/);
  const info = JSON.parse((await live.run(child, "inspect", signal, board))!);
  assert.equal(info.identity, true);
  assert.deepEqual(info.tools, [...publicTools, "read"].sort());
  assert.match(info.requests.join("\n"), /selected conversation[\s\S]*current task/);
  assert.equal(readFileSync(source, "utf8"), original);
  user("subsequent coordinator secret");
  const resumed = await live.run(child, "resume", signal, board);
  assert.equal(JSON.parse(resumed!).requests.length, 4);
  const file = SessionManager.findById(cwd, `${options.id}-api-worker`, join(agent, "swarm", options.id, "api"))!;
  assert.equal(SessionManager.open(file).getHeader()?.parentSession, source);
  assert.doesNotMatch(readFileSync(file, "utf8"), /extension data|private details|hidden command|draft to replace|abandoned branch|subsequent coordinator secret/);
  assert.equal(usage.length, 2);
});

test("coordinator forks accept the session-sync mirror, not arbitrary hard links", { skip: process.platform === "win32" }, async t => {
  const { agent, cwd, ctx, options, signal } = setup(t);
  const root = realpathSync(agent);
  process.env.PI_CODING_AGENT_DIR = root;
  process.env.XDG_STATE_HOME = join(root, "state");
  const stage = join(process.env.XDG_STATE_HOME, "agent-session-sync", "stage", "pi");
  mkdirSync(stage, { recursive: true, mode: 0o700 });
  const sm = SessionManager.create(cwd, join(root, "sessions"));
  sm.appendMessage({ role: "user", content: "synced context", timestamp: 1 });
  const file = sm.getSessionFile()!;
  linkSync(file, join(stage, basename(file)));
  const live = new Workers({ ...ctx, sessionManager: sm }, options);
  t.after(() => live.dispose());
  const child = { ...worker, forkFrom: "coordinator" };
  const info = JSON.parse((await live.run(child, "inspect", signal, board))!);
  assert.match(info.requests.join("\n"), /synced context/);
  linkSync(file, `${file}.link`);
  await assert.rejects(live.run({ ...child, name: "extra" }, "inspect", signal, board), /Unexpected hard link/);
});

test("isolated coordinator forks exclude follow-ups arriving during workspace setup", async t => {
  const { options, ctx, cwd, agent, signal } = setup(t);
  const sm = SessionManager.create(cwd, join(agent, "sessions"));
  sm.appendMessage({ role: "user", content: "delegated context", timestamp: Date.now() });
  const live = new Workers({ ...ctx, sessionManager: sm }, options);
  t.after(() => live.dispose());
  const child = { ...worker, forkFrom: "coordinator", workspace: "share" as const };
  const pending = live.run(child, "inspect", signal, board);
  sm.appendMessage({ role: "user", content: "private concurrent follow-up", timestamp: Date.now() });
  const info = JSON.parse((await pending)!);
  assert.notEqual(info.cwd, cwd);
  assert.match(info.requests.join("\n"), /delegated context/);
  assert.doesNotMatch(info.requests.join("\n"), /private concurrent follow-up/);
  assert.doesNotMatch(live.transcript(worker.name).join("\n"), /private concurrent follow-up/);
  await live.dispose();

  const restored = new Workers({ ...ctx, sessionManager: SessionManager.open(sm.getSessionFile()!) }, options);
  t.after(() => restored.dispose());
  const resumed = JSON.parse((await restored.run(child, "resume", signal, board))!);
  assert.equal(resumed.cwd, info.cwd);
  assert.deepEqual(resumed.requests.slice(0, -1), info.requests);
  assert.doesNotMatch(restored.transcript(child.name).join("\n"), /private concurrent follow-up/);
});

test("failed isolation cannot turn a retry or reload into a later coordinator fork", async t => {
  const { options, ctx, cwd, agent, signal, usage } = setup(t);
  const sm = SessionManager.create(cwd, join(agent, "sessions"));
  sm.appendMessage({ role: "user", content: "delegated context", timestamp: Date.now() });
  const live = new Workers({ ...ctx, sessionManager: sm }, options);
  t.after(() => live.dispose());
  const child = { ...worker, forkFrom: "coordinator", workspace: "share" as const };
  const unsafe = join(cwd, "escape");
  symlinkSync(agent, unsafe);
  await assert.rejects(live.run(child, "inspect", signal, board), /Link leaves workspace/);
  rmSync(unsafe);
  sm.appendMessage({ role: "user", content: "private while paused", timestamp: Date.now() });
  await assert.rejects(live.run(child, "retry", signal, board), /fresh fork.*new name/);
  await live.dispose();

  const restored = new Workers({ ...ctx, sessionManager: SessionManager.open(sm.getSessionFile()!) }, options);
  t.after(() => restored.dispose());
  await assert.rejects(restored.run({ ...child, model: "faux/family/second" }, "retry", signal, board), /fresh fork/);
  assert.deepEqual(restored.transcript(child.name), []);
  assert.equal(usage.length, 0);
});

test("early launch failures and cancellation consume the fork without recording private context", async t => {
  const { options, ctx, cwd, agent, controller, signal, usage } = setup(t);
  const sm = SessionManager.create(cwd, join(agent, "sessions"));
  sm.appendMessage({ role: "user", content: "original private context", timestamp: Date.now() });
  const project = { ...ctx, sessionManager: sm };
  const live = new Workers(project, options);
  t.after(() => live.dispose());
  const fork = { ...worker, forkFrom: "coordinator" };
  const unavailable = { ...fork, name: "unavailable" };
  await assert.rejects(live.run({ ...unavailable, model: "faux/missing" }, "inspect", signal, board), /Unavailable worker model/);
  const denied = { ...fork, name: "denied" };
  project.isProjectTrusted = () => true;
  await assert.rejects(live.run(denied, "inspect", signal, board), /resources differ/);
  project.isProjectTrusted = ctx.isProjectTrusted;
  const cancelled = { ...fork, name: "cancelled" };
  await assert.rejects(live.run(cancelled, "inspect", AbortSignal.abort(), board), /abort/i);
  const interrupted = { ...fork, workspace: "share" as const };
  const pending = live.run(interrupted, "inspect", signal, board);
  controller.abort();
  await assert.rejects(pending, /abort/i);
  await live.dispose();

  sm.appendMessage({ role: "user", content: "new private message", timestamp: Date.now() });
  const restored = new Workers({ ...ctx, sessionManager: SessionManager.open(sm.getSessionFile()!) }, options);
  t.after(() => restored.dispose());
  for (const child of [unavailable, denied, cancelled, interrupted]) {
    await assert.rejects(restored.run(child, "retry", new AbortController().signal, board), /fresh fork/);
    assert.deepEqual(restored.transcript(child.name), []);
  }
  assert.equal(usage.length, 0);
  for (const entry of readdirSync(join(agent, "swarm", options.id), { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) assert.equal(readFileSync(join(entry.parentPath, entry.name)).length, 0);
  }
});

test("a killed worker can be forked into a read-only isolated verifier with a separate recording", async t => {
  const { workers, signal, cwd, notifications } = setup(t);
  mkdirSync(join(cwd, ".pi/extensions"), { recursive: true });
  writeFileSync(join(cwd, ".pi/extensions/untrusted.ts"), "export default () => process.exit(3)");
  const first = JSON.parse((await workers.run(worker, "/not-a-command", signal, board))!);
  assert.equal(first.identity, true);
  assert.equal(first.cwd, cwd);
  assert.equal(first.trusted, false);
  assert.equal(first.thinking, "high");
  assert.deepEqual(first.tools, [...publicTools, "bash", "edit", "read"].sort());
  await workers.remove(worker.name);
  const child = { ...worker, role: "verifier" as const, name: "check", forkFrom: "api", readOnly: true, isolated: true };
  const next = JSON.parse((await workers.run(child, "verify", signal, board))!);
  assert.equal(next.identity, true);
  assert.equal(next.requests.length, 2);
  assert.match(next.requests[0], /not-a-command/);
  assert.notEqual(next.cwd, cwd);
  assert.deepEqual(next.tools, [...publicTools, "read"].sort());
  assert.doesNotMatch(workers.transcript("api").join("\n"), /verify/);
  writeFileSync(join(next.cwd, "unlanded"), "keep me");
  const resumed = JSON.parse((await workers.run(child, "again", signal, board))!);
  assert.equal(resumed.cwd, next.cwd);
  assert.equal(resumed.requests.length, 3);
  await workers.remove("check");
  assert.equal(readFileSync(join(next.cwd, "unlanded"), "utf8"), "keep me");
  assert.ok(notifications.some(text => text.includes(next.cwd)));
});

test("retain trusted project hooks and CLI-only extensions without granting additional tools", async t => {
  const { ctx, options, signal, cwd } = setup(t);
  mkdirSync(join(cwd, ".pi/extensions"), { recursive: true });
  writeFileSync(join(cwd, ".pi/extensions/gate.ts"), `
    export default pi => pi.on("tool_call", event => {
      if (event.toolName === "status") return { block: true, reason: "Project policy" };
    });
  `);
  const project = { ...ctx, isProjectTrusted: () => true };
  const trusted = new Workers(project, { ...options, policy: capturePolicy(project) });
  t.after(() => trusted.dispose());
  const reply = await trusted.run(worker, "project gate", signal, board);
  assert.match(reply!, /Project policy/);

  const original = process.argv;
  process.argv = [...original, "-ne", "-e", resolve("test/fixtures/worker-provider.ts")];
  t.after(() => { process.argv = original; });
  const cliOnly = new Workers(ctx, { ...options, policy: capturePolicy(ctx), tools: [] });
  t.after(() => cliOnly.dispose());
  const result = JSON.parse((await cliOnly.run({ ...worker, name: "cli" }, "inspect", signal, board))!);
  assert.deepEqual(result.tools, publicTools);
});

test("explicit -e packages in empty projects and trusted local installs work without relocation", async t => {
  const { ctx, options, agent, cwd, signal } = setup(t);
  const project = { ...ctx, isProjectTrusted: () => true };
  const pkg = join(agent, "local-package");
  mkdirSync(pkg);
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "local-gate", pi: { extensions: ["./index.ts"] } }));
  writeFileSync(join(pkg, "index.ts"), `export default pi => {
    pi.on("tool_call", () => ({ block: true, reason: "Local package hook" }));
  }`);
  const original = process.argv;
  t.after(() => { process.argv = original; });
  process.argv = [...original, "--agent-dir", agent, "-e", pkg];
  const explicit = new Workers(project, { ...options, policy: capturePolicy(project) });
  t.after(() => explicit.dispose());
  assert.match((await explicit.run(worker, "project gate", signal, board))!, /Local package hook/);

  process.argv = original;
  mkdirSync(join(cwd, ".pi"));
  writeFileSync(join(cwd, ".pi/settings.json"), JSON.stringify({ packages: [pkg] }));
  const installed = new Workers(project, { ...options, policy: capturePolicy(project) });
  t.after(() => installed.dispose());
  assert.match((await installed.run({ ...worker, name: "local" }, "project gate", signal, board))!, /Local package hook/);
  await assert.rejects(installed.run({ ...worker, name: "copy", isolated: true }, "inspect", signal, board), /relocated/);
});

test("missing or stale session-start trust cannot authorize newly added extensions", async t => {
  const { ctx, options, cwd, signal } = setup(t);
  const project = { ...ctx, isProjectTrusted: () => true };
  const policy = capturePolicy(project); // Pi considers a resource-free directory trusted
  mkdirSync(join(cwd, ".pi/extensions"), { recursive: true });
  writeFileSync(join(cwd, ".pi/extensions/new.ts"), "export default () => process.exit(3)");
  for (const snapshot of [undefined, policy]) {
    const live = new Workers(project, { ...options, policy: snapshot });
    await assert.rejects(live.run(worker, "inspect", signal, board), /session start/);
    await live.dispose();
  }
});

test("trusted worker verifies both source and isolated resources on each wake", async t => {
  const { ctx, options, cwd, signal } = setup(t);
  const project = { ...ctx, isProjectTrusted: () => true };
  mkdirSync(join(cwd, ".pi/extensions"), { recursive: true });
  const gate = join(cwd, ".pi/extensions/gate.ts");
  writeFileSync(gate, "export default () => {}");
  const live = new Workers(project, { ...options, policy: capturePolicy(project) });
  t.after(() => live.dispose());
  const isolated = { ...worker, isolated: true };
  const info = JSON.parse((await live.run(isolated, "inspect", signal, board))!);
  assert.equal(info.trusted, true);
  writeFileSync(join(info.cwd, ".pi/extensions/new.ts"), "export default () => process.exit(4)");
  await assert.rejects(live.run(isolated, "again", signal, board), /resources differ/);
  writeFileSync(gate, "export default () => process.exit(5)");
  await assert.rejects(live.run({ ...worker, name: "shared" }, "again", signal, board), /resources differ/);
});

test("CLI gates retain their boolean flags, but never forward valued flags", async t => {
  const { ctx, options, signal, agent } = setup(t);
  const gate = join(agent, "gate.ts");
  writeFileSync(gate, `export default pi => {
    for (const name of ["require-approval", "plan", "auto-approve"]) pi.registerFlag(name, { type: "boolean" });
    pi.on("before_agent_start", event => ({ systemPrompt: event.systemPrompt + " extra CLI instructions" }));
    pi.on("tool_call", () => {
      if (pi.getFlag("require-approval") && pi.getFlag("plan") && !pi.getFlag("auto-approve")) {
        return { block: true, reason: "CLI gate active" };
      }
    });
  }`);
  const original = process.argv;
  t.after(() => { process.argv = original; });
  process.argv = [...original, "--agent-dir", agent, "-e", gate, "--require-approval", "--plan"];
  const live = new Workers(ctx, { ...options, policy: capturePolicy(ctx) });
  t.after(() => live.dispose());
  assert.match((await live.run(worker, "project gate", signal, board))!, /CLI gate active/);
  const info = JSON.parse((await live.run(worker, "inspect", signal, board))!);
  assert.equal(info.appended, true);
  assert.equal(info.identity, true, "forced CLI prompt must retain member instructions");
  process.argv.push("--private-config", "sensitive-option");
  const unsafe = new Workers(ctx, { ...options, policy: capturePolicy(ctx) });
  await assert.rejects(unsafe.run(worker, "inspect", signal, board), error =>
    error instanceof Error && /inherit/.test(error.message) && !error.message.includes("sensitive-option"));
  await unsafe.dispose();
});

test("a wrapper may repeat the parent's approval flag, not introduce a new one", async t => {
  const { ctx, options, signal, agent } = setup(t);
  const gate = join(agent, "wrapper-flag.ts");
  writeFileSync(gate, `export default pi => pi.registerFlag("auto-approve", { type: "boolean" })`);
  const original = process.argv;
  t.after(() => { process.argv = original; });
  process.argv = [...original, "-e", gate];
  process.env.PI_TEST_BIN = process.env.PI_SWARM_PI;
  process.env.PI_SWARM_PI = join(agent, "wrapper");
  writeFileSync(process.env.PI_SWARM_PI, '#!/usr/bin/env bash\nexec "$PI_TEST_BIN" "$@" --auto-approve\n', { mode: 0o700 });
  const denied = new Workers(ctx, { ...options, policy: capturePolicy(ctx) });
  await assert.rejects(denied.run(worker, "inspect", signal, board), /launcher changed/);
  await denied.dispose();
  process.argv.push("--auto-approve");
  const normal = new Workers(ctx, { ...options, policy: capturePolicy(ctx) });
  t.after(() => normal.dispose());
  assert.equal(JSON.parse((await normal.run(worker, "inspect", signal, board))!).identity, true);
});

test("permission hooks wait for a human, pass denial through and never approve silently", { timeout: 20_000 }, async t => {
  const { workers, ctx, signal, options } = setup(t);
  let onWaiting!: () => void;
  const waiting = new Promise<void>(resolve => { onWaiting = resolve; });
  const seen: string[] = [];
  ctx.ui.confirm = async (title, message) => {
    seen.push(`${title}: ${message}`);
    return false;
  };
  const gated = new Workers(ctx, { ...options, changed() { if (gated.pending()) onWaiting(); } });
  t.after(() => gated.dispose());
  const run = gated.run(worker, "approve", signal, board);
  await Promise.race([waiting, run.then(() => assert.fail("permission gate bypassed"))]);
  assert.equal(gated.pending(), 1);
  assert.equal(workers.pending(), 0);
  await Promise.all([gated.answer(), gated.answer()]);
  assert.match((await run)!, /Blocked by permission gate/);
  assert.deepEqual(seen, ["@api: Allow status?: Check \\u001b[2Jrequest"]);
  assert.equal(gated.pending(), 0);
});

test("aborting during a tool approval reaps the RPC process and clears the prompt", { timeout: 20_000 }, async t => {
  const { ctx, controller, signal, options } = setup(t);
  const gated = new Workers(ctx, { ...options, changed() { if (gated.pending()) controller.abort(); } });
  t.after(() => gated.dispose());
  await assert.rejects(gated.run(worker, "approve", signal, board), /abort/i);
  assert.equal(gated.pending(), 0);
});

test("dispose aborts concurrent runs and closes the active confirmation", { timeout: 20_000 }, async t => {
  const { ctx, options, signal } = setup(t);
  let started!: () => void;
  const showing = new Promise<void>(resolve => { started = resolve; });
  let aborted = false;
  ctx.ui.confirm = async (_title, _message, dialog) => new Promise(resolve => {
    dialog?.signal?.addEventListener("abort", () => { aborted = true; resolve(false); }, { once: true });
    started();
  });
  const live = new Workers(ctx, { ...options, changed() { if (live.pending() === 2) void live.answer(); } });
  t.after(() => live.dispose());
  const tasks = [worker, { ...worker, name: "two" }].map(m => live.run(m, "approve", signal, board));
  await assert.rejects(live.run(worker, "duplicate", signal, board), /already running/);
  await Promise.race([showing, ...tasks]);
  const stopped = Promise.all(tasks.map(task => assert.rejects(task, /aborted/)));
  await live.dispose();
  await stopped;
  assert.equal(aborted, true);
  assert.equal(live.pending(), 0);
});

test("dispose is bounded when an extension helper inherits stderr and ignores TERM", { timeout: 8_000 }, async t => {
  const { ctx, options, signal, agent } = setup(t);
  mkdirSync(join(agent, "extensions"));
  writeFileSync(join(agent, "extensions/helper.ts"), `
    import { spawn } from "node:child_process";
    import { once } from "node:events";
    export default pi => pi.on("before_agent_start", async (_event, ctx) => {
      const child = spawn(process.execPath, ["-e", 'process.on("SIGTERM", () => {}); console.log("ready"); setTimeout(() => {}, 15000)'],
        { stdio: ["ignore", "pipe", "inherit"] });
      await once(child.stdout, "data");
      child.stdout.destroy();
      child.unref();
      await ctx.ui.input("Waiting");
    });
  `);
  let ready!: () => void;
  const waiting = new Promise<void>(resolve => { ready = resolve; });
  const live = new Workers(ctx, { ...options, changed() { if (live.pending()) ready(); } });
  t.after(() => live.dispose());
  const task = live.run(worker, "hold", signal, board);
  await Promise.race([waiting, task]);
  const stopped = assert.rejects(task, /aborted/);
  await live.dispose();
  await stopped;
  assert.equal(live.pending(), 0);
});

test("wait for agent_settled, not the earlier low-level agent_end", async t => {
  const { workers, signal, usage } = setup(t);
  assert.equal(await workers.run(worker, "continue", signal, board), "final");
  assert.equal(usage.length, 2);
});

test("RPC parent can answer worker questions, including cancellation, without access to keyboard shortcuts", async t => {
  const { ctx, signal, options } = setup(t);
  const rpc = new Workers({ ...ctx, mode: "rpc", ui: {
    ...ctx.ui, select: async (_, options) => options[1],
    input: async (title, hint) => title.includes("Details") ? `${hint}\nline 2` : undefined,
  } }, options);
  t.after(() => rpc.dispose());
  const response = await rpc.run(worker, "questions", signal, board);
  assert.deepEqual(JSON.parse(response!), { choice: "B", edit: "prefill\nline 2" });
  assert.equal(rpc.pending(), 0);
});

test("cancelled editor requests release the queue even before a stale UI response settles", { timeout: 8_000 }, async t => {
  const { ctx, controller, signal, options } = setup(t);
  let opened!: () => void;
  const waiting = new Promise<void>(resolve => { opened = resolve; });
  let late!: (text: string) => void;
  let dialogSignal: AbortSignal | undefined;
  const live = new Workers({ ...ctx, mode: "rpc", ui: { ...ctx.ui,
    input: async (title, hint, dialog) => {
      if (title.startsWith("@next")) return `edited ${hint}`;
      dialogSignal = dialog?.signal;
      opened();
      return new Promise<string>(resolve => { late = resolve; });
    },
  } }, options);
  t.after(() => live.dispose());
  const first = live.run(worker, "draft", signal, board);
  await Promise.race([waiting, first]);
  controller.abort();
  await assert.rejects(first, /abort/i);
  assert.equal(dialogSignal?.aborted, true);
  const reply = await live.run({ ...worker, name: "next" }, "draft", new AbortController().signal, board);
  assert.equal(reply, "edited draft proposal");
  late("stale");
  assert.equal(live.pending(), 0);
});

test("rate limit errors pause after one request without writing global retry settings", async t => {
  const { workers, signal, usage, agent, settings } = setup(t);
  await assert.rejects(workers.run(worker, "quota", signal, board), /429 rate limit/);
  assert.equal(usage.length, 1);
  assert.equal(readFileSync(join(agent, "settings.json"), "utf8"), settings);
});

test("reject unsafe state, symlinked storage, invalid models and missing Pi executables", async t => {
  const { workers, signal, ctx, options, agent, cwd } = setup(t);
  process.env.PI_SWARM_PI = join(agent, "not installed");
  assert.throws(() => new Workers(ctx, { ...options, id: "../other" }), /ID/);
  for (const patch of [{ name: "../evil" }, { forkFrom: "../../victim" }, { model: "--agent-dir/evil" }, { model: "faux/not-installed" }]) {
    await assert.rejects(workers.run({ ...worker, ...patch }, "", signal, board), /Invalid|Expected|Unavailable/);
  }
  await assert.rejects(workers.run(worker, "", signal, board), /ENOENT/);
  symlinkSync(cwd, join(agent, "swarm", options.id, "other"));
  await assert.rejects(workers.run({ ...worker, name: "other" }, "", signal, board), /Unsafe/);
  await workers.dispose();
  await assert.rejects(workers.run(worker, "", signal, board), /Inactive/);
});
