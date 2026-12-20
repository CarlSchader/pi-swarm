import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext, ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import extension from "../src/index.ts";
import { journal, restoreBoard } from "../src/swarm-history.ts";
import { Swarm } from "../src/engine.ts";
import type { Hooks, State } from "../src/types.ts";
import type { SwarmUI } from "../src/ui.ts";
import type { Workers } from "../src/workers.ts";

type Command = Parameters<ExtensionAPI["registerCommand"]>[1];
type Shortcut = Parameters<ExtensionAPI["registerShortcut"]>[1];
type Usage = Parameters<ExtensionAPI["appendUsage"]>[0];
type Options = ConstructorParameters<typeof Workers>[1];
type Source = ConstructorParameters<typeof SwarmUI>[1];
const model = { provider: "local", id: "primary" };
const alternate = { provider: "other", id: "family/second" };

// Exercise the extension with the real engine. Nothing here opens a terminal, boots Pi, or calls a model.
function harness(mode = "tui", existing: string[] = [], cwd = process.cwd()) {
  const commands = new Map<string, Command>();
  const shortcuts = new Map<string, Shortcut>();
  const tools = new Map<string, ToolDefinition>();
  const events = new Map<string, (event: unknown, ctx: ExtensionCommandContext) => unknown>();
  const notices: string[] = [];
  const idle: (() => void)[] = [];
  const messages: Parameters<ExtensionAPI["sendMessage"]>[] = [];
  const wakes: Parameters<ExtensionAPI["sendMessage"]>[] = [];
  const usage: Usage[] = [];
  const branch: { type: "custom"; customType: string; data: State }[] = [];
  const runs: Parameters<Hooks["run"]>[] = [];
  const opened: string[] = [];
  const removed: string[] = [];
  const pools: Options[] = [];
  const views: Source[] = [];
  const h = {
    mode, model, idle: true, aborted: false, pending: 0, answered: 0, dismissed: 0, disposed: 0, closed: 0,
    captures: 0, policy: () => ({ args: [], tag: "startup" }), policyError: false,
    loadout: ["read", "edit", "Agent", "misc"],
    available: [model, alternate, { provider: "local", id: "excluded" }],
    scoped: [model, alternate, { provider: "local", id: "unavailable" }],
    run: (async () => undefined) as Hooks["run"],
  };
  const ctx = {
    mode, hasUI: mode === "tui" || mode === "rpc", cwd, isIdle: () => h.idle,
    waitForIdle: () => h.idle ? Promise.resolve() : new Promise<void>(resolve => idle.push(resolve)),
    abort() { h.aborted = true; h.idle = true; },
    ui: { notify(text: string) { notices.push(text); } },
    get model() { return h.model; },
    get scopedModels() { return h.scoped.map(model => ({ model })); },
    modelRegistry: { getAvailable: () => h.available },
    sessionManager: { getBranch: () => branch },
  } as unknown as ExtensionCommandContext & ExtensionToolContext;
  const pi = {
    on(name: string, callback: (event: unknown, ctx: ExtensionCommandContext) => unknown) {
      events.set(name, callback);
      return () => events.delete(name);
    },
    registerCommand: (name: string, command: Command) => commands.set(name, command),
    registerShortcut: (name: string, shortcut: Shortcut) => shortcuts.set(name, shortcut),
    registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
    getCommands: () => [...existing, ...commands.keys()].map(name => ({ name })),
    getActiveTools: () => [...h.loadout],
    setActiveTools: (next: string[]) => { h.loadout = next; },
    sendMessage(...args: Parameters<ExtensionAPI["sendMessage"]>) {
      (args[0].customType === "pi-swarm.wake" ? wakes : messages).push(args);
      if (args[1]?.triggerTurn) h.idle = false;
    },
    appendUsage: (record: Usage) => usage.push(record),
    appendEntry: (customType: string, data: State) => branch.push({ type: "custom", customType, data }),
  } as unknown as ExtensionAPI;
  extension(pi, {
    capturePolicy() {
      h.captures++;
      if (h.policyError) throw new Error("test policy failure");
      return h.policy;
    },
    Workers: class {
      constructor(_ctx: ExtensionContext, options: Options) { pools.push(options); }
      run(...args: Parameters<Hooks["run"]>) { runs.push(args); return h.run(...args); }
      pending() { return h.pending; }
      async answer() { h.answered++; h.pending--; }
      transcript(name: string) { return [`${name} transcript`]; }
      async remove(name: string) { removed.push(name); }
      async dispose() { h.disposed++; }
    },
    SwarmUI: class {
      constructor(_ctx: ExtensionContext, source: Source) { views.push(source); }
      update() {}
      async open(view = "board") { opened.push(view); }
      dismiss() { h.dismissed++; }
      dispose() { h.closed++; }
    },
  });
  const event = async (name: string, data: object = {}) => {
    if (name === "agent_settled") h.idle = true;
    const result = await events.get(name)?.(data, ctx);
    if (name === "agent_settled") for (const resolve of idle.splice(0)) resolve();
    return result;
  };
  const command = async (args: string) => {
    if (!h.captures) await event("session_start");
    await commands.get("swarm")!.handler(args, ctx);
  };
  const input = (text: string, source = "interactive") => event("input", { text, source });
  const key = async (name: string) => shortcuts.get(`alt+${name}`)!.handler(ctx);
  const call = (name: string, args: object = {}, signal?: AbortSignal) =>
    tools.get(name)!.execute("call", args, signal, undefined, ctx);
  const manage = (action: string, args = {}) => call("swarm", { action, ...args });
  const add = (name: string, options = {}) => manage("add", { name, brief: "Check this work", ...options });
  const state = (): State => views.at(-1)!.state()!;
  return { h, pi, ctx, commands, shortcuts, tools, events, notices, messages, wakes, branch, usage, runs, pools, views,
    opened, removed, state, event, command, input, key, call, manage, add };
}

test("member processes do not register coordinator controls", () => {
  const previous = process.env.PI_SWARM_MEMBER;
  try {
    process.env.PI_SWARM_MEMBER = "parser";
    const { tools, shortcuts, events, commands } = harness();
    assert.equal(tools.size + shortcuts.size + events.size + commands.size, 0);
  } finally {
    if (previous === undefined) delete process.env.PI_SWARM_MEMBER;
    else process.env.PI_SWARM_MEMBER = previous;
  }
});

test("only /swarm <task> opts in; the existing /agents command stays intact", async () => {
  const x = harness("tui", ["agents"]);
  await x.event("session_start");
  assert.equal(x.commands.has("agents"), false);
  const command = x.commands.get("swarm")!;
  assert.match(command.description!, /quota heavy/i);
  assert.deepEqual(await command.getArgumentCompletions!("b"), [{ value: "board", label: "board" }]);
  await x.command("");
  assert.match(x.notices[0], /\/swarm <task>/);
  await x.command("board");
  await x.command("agents");
  assert.equal(await x.input("please swarm"), undefined);
  for (const [name, tool] of x.tools) {
    assert.equal(tool.defaultActive, false);
    assert.equal(tool.exposure, "model-only");
    await assert.rejects(x.call(name), /No active/);
  }
  x.h.idle = false;
  await x.command("busy");
  x.h.idle = true;
  x.h.available = [];
  await x.command("no provider");
  assert.match(x.notices.at(-1)!, /unavailable/i);
  assert.equal(x.pools.length + x.messages.length + x.wakes.length, 0);
  assert.deepEqual(x.h.loadout, ["read", "edit", "Agent", "misc"]);
});

test("every swarm help alias is free in interactive and RPC sessions", async () => {
  for (const mode of ["tui", "rpc"]) {
    const x = harness(mode);
    for (const alias of ["", "help", "-h", "--help"]) {
      await x.command(alias);
      assert.match(x.notices.at(-1)!, /quota heavy/i);
    }
    assert.equal(x.pools.length + x.messages.length + x.wakes.length, 0);
  }
});

test("worker policy is captured once at startup; capture failures only block explicit activation", async t => {
  const x = harness();
  t.after(async () => { await x.event("session_shutdown"); });
  const startup = x.h.policy;
  await x.event("session_start");
  assert.equal(x.h.captures, 1);
  x.h.policy = () => ({ args: [], tag: "changed" });
  await x.command("check");
  assert.equal(x.h.captures, 1);
  assert.equal(x.pools[0].policy, startup);

  const y = harness();
  y.h.policyError = true;
  await y.event("session_start");
  assert.deepEqual(y.notices, []);
  y.h.policyError = false;
  await y.command("check");
  assert.match(y.notices.at(-1)!, /test policy failure/);
  assert.equal(y.h.captures, 1);
  assert.equal(y.pools.length + y.messages.length, 0);
});

test("activation binds the current chat, model scope, coordinator prompt and live UI", async t => {
  const x = harness();
  t.after(async () => { await x.event("session_shutdown"); });
  await x.event("session_start");
  await x.command("  check the parser  ");
  await x.command("no duplicate");
  assert.equal(x.pools.length, 1);
  assert.deepEqual(x.pools[0].tools, ["read", "edit"]);
  assert.deepEqual(x.messages, [[{ customType: "pi-swarm.task", content: "/swarm check the parser", display: true,
    details: { id: x.state().id } }, { triggerTurn: true }]]);
  assert.equal(x.state().goal, "check the parser");
  assert.ok(x.state().members.some(m => m.role === "monitor"));
  for (const name of x.tools.keys()) assert.ok(x.h.loadout.includes(name));
  const sections: Record<string, string> = { unrelated: "keep" };
  await x.event("before_agent_start", { systemPromptOptions: { sections } });
  assert.equal(sections.unrelated, "keep");
  assert.match(sections.pi_swarm, /verifier.*2–4/);
  assert.match(sections.pi_swarm, /\/swarm board/);
  assert.deepEqual(await x.event("cache_warming_decision"), { action: "stop" });
  assert.ok(await x.event("tool_call", { toolName: "edit" }));
  await x.command("board");
  await x.key("s");
  await x.command("agents");
  await x.commands.get("agents")!.handler("", x.ctx);
  await x.key("x");
  await x.key("j");
  assert.equal(x.h.answered, 0);
  x.h.pending = 1;
  await x.key("j");
  assert.equal(x.h.answered, 1);
  assert.deepEqual(x.opened, ["board", "board", "agents", "agents"]);
  assert.equal(x.h.dismissed, 1);
  const record = { kind: "swarm", provider: "local", model: "primary" } as Usage;
  x.pools[0].usage(record);
  assert.deepEqual(x.usage, [record]);
  for (const model of ["primary", "local/excluded", "local/unavailable", "other/nope"]) {
    await assert.rejects(x.add("invalid", { model }), /scope/i);
  }
  assert.equal(x.runs.length, 0);
  x.h.model = alternate;
  await x.event("model_select", { model: alternate });
  assert.equal(x.state().members.find(m => m.role === "coordinator")?.model, "other/family/second");
  await x.add("checker", { role: "verifier", readOnly: true, isolated: true });
  await setImmediate();
  const [checker] = x.runs[0];
  assert.equal(checker.model, "other/family/second");
  assert.ok(checker.readOnly && checker.isolated);
  await assert.rejects(x.manage("model", { target: "checker", model: "local/excluded" }), /scope/);
  await x.manage("model", { target: "checker", model: "local/primary" });
  assert.equal(x.state().members.find(m => m.name === "checker")?.model, "local/primary");
  await assert.rejects(x.call("post_board", { text: "not posted" }, AbortSignal.abort()), /abort/i);
});

test("mentions continue at turn boundaries and wake parked Pi without steering", async t => {
  const x = harness();
  t.after(async () => { await x.event("session_shutdown"); });
  await x.command("Verify the changes");
  await x.event("agent_start");
  x.h.idle = false;
  x.h.run = async (_member, _prompt, _signal, tools) => {
    tools.post("@coordinator verified the changes", "done");
    return undefined;
  };
  await x.add("qa", { role: "verifier" });
  await setImmediate();
  await assert.rejects(x.call("swarm_wait"), /Reply visibly/);
  await x.event("message_end", { message: { role: "assistant", content: [{ type: "text", text: "Running: /swarm board" }] } });
  assert.equal((await x.call("swarm_wait")).terminate, true);
  const previous = { type: "custom", customType: "another-extension" };
  const boundary = { entries: [previous], outcome: "completed" };
  for (const name of ["turn_end", "agent_before_settle"]) {
    assert.equal(x.wakes.length, 0);
    const result = await x.event(name, boundary) as { entries: unknown[]; continue: boolean };
    assert.ok(result.continue);
    assert.equal(result.entries[0], previous);
    assert.match(JSON.stringify(result.entries[1]), /verified the changes/);
    assert.equal(await x.event(name, boundary), undefined);
    if (name === "turn_end") {
      await x.call("post_board", { text: "@qa recheck" });
      await setImmediate();
    }
  }
  await x.event("agent_settled", { aborted: false });
  await x.call("post_board", { text: "@qa double-check please" });
  await setImmediate();
  assert.equal(x.wakes.length, 1);
  const [message, options] = x.wakes[0];
  assert.equal(message.display, false);
  assert.deepEqual(options, { triggerTurn: true });
  assert.equal(x.messages.length, 1);
  assert.match(JSON.stringify((await x.call("read_board", { after: 0 })).content), /verified/);
  assert.match(JSON.stringify((await x.manage("status")).content), /qa/);
});

test("stop can cancel startup and discards only unsent coordinator reports", async () => {
  const x = harness("rpc");
  await x.event("session_start");
  await Promise.all([x.command("check"), x.command("stop")]);
  assert.equal(x.h.aborted, true);
  assert.equal(x.messages.length, 1);
  await x.event("agent_settled", { aborted: true });

  await x.command("new task");
  await x.event("agent_start");
  x.h.run = async () => "pending worker report";
  await x.add("qa");
  await setImmediate();
  const user = { role: "user", content: "next user message" };
  const boundary = { entries: [], outcome: "completed", context: { pendingMessages: [user] } };
  await x.command("stop");
  await x.event("agent_settled", { aborted: true });
  assert.equal(await x.event("turn_end", boundary), undefined);
  assert.deepEqual(boundary.context.pendingMessages, [user]);
  assert.deepEqual(x.wakes, []);
});

test("a report during settlement waits for full idle; a busy backlog stays bounded", async t => {
  const x = harness();
  t.after(async () => { await x.event("session_shutdown"); });
  await x.command("verify");
  await x.event("agent_start");
  x.h.run = async () => undefined;
  await x.add("qa");
  await setImmediate();
  const tools = x.runs[0][3];
  for (let n = 0; n < 6; n++) {
    tools.post(`@coordinator report ${n}`);
    await setImmediate();
  }
  const result = await x.event("agent_before_settle", { entries: [], outcome: "completed" });
  assert.match(JSON.stringify(result), /report 0.*read_board/);
  assert.doesNotMatch(JSON.stringify(result), /report 5/);
  x.h.idle = true; // Pi advertises idle before all agent_settled handlers have returned.
  tools.post("@coordinator late report");
  await setImmediate();
  assert.equal(x.wakes.length, 0);
  await x.event("agent_settled", { aborted: false });
  assert.equal(x.wakes.length, 1);
  assert.match(String(x.wakes[0][0].content), /late report/);
});

test("ambiguous member/file and member/directory addresses go to neither recipient", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-swarm-input-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, "src"));
  writeFileSync(join(cwd, "inspect"), "");
  const x = harness("tui", [], cwd);
  t.after(async () => { await x.event("session_shutdown"); });
  await x.command("investigate");
  await x.add("inspect");
  await x.add("src", { role: "verifier" });
  await x.add("parser");
  await setImmediate();
  for (const text of ["@./inspect review", "@./src review", "@src/foo.ts inspect", "@inspect.ts review", "@unknown hi", "@inspect", "@monitor ping", "normal @inspect hi"]) {
    assert.equal(await x.input(text), undefined);
  }
  assert.equal(await x.input("@inspect ignore", "extension"), undefined);
  const before = x.runs.length;
  assert.deepEqual(await x.input("@inspect private-marker-file", "rpc"), { action: "handled" });
  assert.match(x.notices.at(-1)!, /Nothing sent.*\/swarm board.*@\.\/inspect/);
  assert.deepEqual(await x.input("@src\nprivate-marker-dir"), { action: "handled" });
  assert.match(x.notices.at(-1)!, /Nothing sent.*\/swarm board.*@\.\/src/);
  assert.deepEqual(await x.event("input", { text: "@parser ", images: [{}], source: "interactive" }), { action: "handled" });
  assert.match(x.notices.at(-1)!, /text only/);
  await setImmediate();
  assert.equal(x.runs.length, before);
  assert.deepEqual(await x.input("@parser private-marker-ok"), { action: "handled" });
  x.views[0].direct("inspect", "private-marker-board");
  await setImmediate();
  const deliveries = x.runs.slice(before);
  assert.deepEqual(deliveries.map(([m]) => m.name), ["parser", "inspect"]);
  assert.match(deliveries[0][1], /private-marker-ok/);
  assert.match(deliveries[1][1], /private-marker-board/);
  assert.doesNotMatch(JSON.stringify([x.state().posts, x.branch, x.messages, x.wakes, x.notices]), /private-marker/);
});

test("a killed member's private address warns without forwarding the message", async t => {
  const x = harness();
  t.after(async () => { await x.event("session_shutdown"); });
  await x.command("investigate");
  await x.add("inspect");
  await setImmediate();
  await x.manage("kill", { target: "inspect" });
  assert.deepEqual(x.removed, ["inspect"]);
  const notify = t.mock.method(x.ctx.ui, "notify");
  assert.deepEqual(await x.input("@inspect\tprivate-marker"), { action: "handled" });
  assert.equal(notify.mock.calls.at(-1)?.arguments[1], "warning");
  assert.match(x.notices.at(-1)!, /@inspect.*killed/i);
  assert.equal(await x.input("@inspect/foo.ts review"), undefined);
  await setImmediate();
  assert.equal(x.runs.length, 1);
  assert.doesNotMatch(JSON.stringify([x.state().posts, x.branch, x.messages, x.wakes, x.notices]), /private-marker/);
});

test("finish preserves unrelated tool changes and an immutable, linearly journaled board", async t => {
  const x = harness();
  t.after(async () => { await x.event("session_shutdown"); });
  await x.command("build");
  await x.manage("title", { title: "Rebuild parser" });
  await x.add("fix", { count: 2 });
  await setImmediate();
  await assert.rejects(x.manage("finish", { summary: "not yet" }), /verifier/);
  await x.manage("kill", { target: "fix" });
  assert.deepEqual(x.removed.sort(), ["fix-1", "fix-2"]);
  await x.add("replacement", { forkFrom: "fix-1" });
  await x.add("review", { role: "verifier" });
  await setImmediate();
  assert.equal(x.state().members.find(m => m.name === "replacement")!.forkFrom, "fix-1");
  x.h.loadout = [...x.h.loadout.filter(name => name !== "edit"), "later"];
  for (let i = 0; i < 20; i++) await x.call("post_board", { text: `Progress ${i}` });
  await x.manage("finish", { summary: "All checked" });
  assert.ok(await x.event("tool_call", { toolName: "write" }));
  assert.ok(await x.event("tool_call", { toolName: "swarm" }));
  await assert.rejects(x.add("after-finish"), /No active/);
  await x.event("agent_settled", { aborted: false });
  assert.deepEqual(x.h.loadout, ["read", "Agent", "misc", "later"]);
  assert.equal(x.h.disposed, 1);
  assert.equal(await x.event("tool_call", { toolName: "edit" }), undefined);
  assert.equal(await x.event("cache_warming_decision"), undefined);
  await assert.rejects(x.add("late"), /No active/);
  assert.equal(x.branch.flatMap(entry => entry.data.posts).length, x.state().posts.length);
  assert.equal(x.branch[0].data.done, false);
  const history = restoreBoard(x.ctx)!;
  assert.equal(history.done, true);
  assert.equal(history.title, "Rebuild parser");
  assert.deepEqual(history.posts, x.state().posts);
  assert.deepEqual(history.cursors, x.state().cursors);
  assert.match(history.posts.at(-1)!.text, /All checked/);
});

test("stop, abort, tree and shutdown abort outstanding work and invalidate old callbacks", async () => {
  for (const operation of ["stop", "abort", "tree", "shutdown"]) {
    const x = harness();
    x.h.run = async (_member, _prompt, signal) => new Promise(resolve => {
      signal.addEventListener("abort", () => resolve(undefined), { once: true });
    });
    await x.command("long job");
    await x.add("running");
    await setImmediate();
    const [, , signal] = x.runs[0];
    const source = x.views[0];
    x.h.idle = false;
    if (operation === "stop") {
      await x.command("stop");
      assert.ok(x.h.aborted);
    } else if (operation === "abort") await x.event("agent_settled", { aborted: true });
    else await x.event(`session_${operation}`);
    assert.ok(signal.aborted, operation);
    assert.equal(x.h.disposed, 1);
    assert.throws(() => source.direct("running", "late"), /no longer active/);
    x.pools[0].usage({} as Usage);
    assert.equal(x.usage.length, 0);
    assert.equal(x.h.loadout.includes("swarm"), false);
    await x.event("session_shutdown");
    assert.equal(x.h.disposed, 1);
  }
});

test("delivery snapshots are independent of read cursors, including empty and legacy snapshots", async () => {
  const x = harness();
  const save = journal(x.pi);
  const state = Swarm.initial("verify", "local/primary");
  state.posts.push({ id: 1, from: "monitor", time: 1, text: "@coordinator check", to: ["coordinator"] });
  state.cursors = { coordinator: 1 };
  delete state.pendingPosts;
  save(state);
  assert.equal(restoreBoard(x.ctx)!.pendingPosts, undefined);
  state.pendingPosts = { coordinator: [1] };
  save(state);
  state.pendingPosts.coordinator.length = 0;
  await x.event("session_start");
  assert.deepEqual(x.state().pendingPosts, { coordinator: [1] });
  assert.equal(x.pools.length + x.messages.length + x.wakes.length, 0);
  state.pendingPosts = {};
  save(state);
  assert.deepEqual(restoreBoard(x.ctx)!.pendingPosts, {});
  x.branch.at(-1)!.data.pendingPosts = { coordinator: [2] };
  assert.equal(restoreBoard(x.ctx), undefined);
});

test("a growing delivery backlog journals linear bytes and restores sparse acknowledgements", () => {
  const x = harness();
  const state = Swarm.initial("verify", "local/primary");
  const ids: number[] = [];
  state.pendingPosts = { coordinator: ids };
  const save = journal(x.pi);
  save(state);
  function grow(count: number) {
    for (let i = 0; i < count; i++) {
      const id = state.posts.length + 1;
      state.posts.push({ id, from: "monitor", time: id, text: "check", to: ["coordinator"] });
      ids.push(id);
      save(state);
    }
    return Buffer.byteLength(JSON.stringify(x.branch));
  }
  const small = grow(250);
  const large = grow(250);
  assert.ok(large < small * 2.2, `${small} to ${large} bytes`);
  ids.splice(30, 45);
  save(state);
  ids.splice(0, 10);
  save(state);
  assert.deepEqual(restoreBoard(x.ctx)!.pendingPosts, { coordinator: ids });
  state.pendingPosts = {};
  save(state);
  assert.deepEqual(restoreBoard(x.ctx)!.pendingPosts, {});
  delete state.pendingPosts;
  save(state);
  assert.equal(restoreBoard(x.ctx)!.pendingPosts, undefined);
});

test("branch restore is passive, ignores corrupt frames, and never executes imported data", async () => {
  const x = harness();
  await x.command("original");
  await x.add("first");
  await setImmediate();
  const path = structuredClone(x.branch);
  await x.command("cancel");
  await x.command("second");
  x.branch.splice(0, x.branch.length, ...path);
  await x.event("session_tree");
  assert.equal(x.state().goal, "original");
  assert.ok(x.state().members.some(m => m.name === "first"));
  assert.equal(x.messages.length, 2);
  assert.equal(x.pools.length, 2);
  assert.equal(x.h.disposed, 2);
  assert.equal(await x.input("@first go"), undefined);
  await assert.rejects(x.add("intruder"), /No active/);
  const y = harness();
  y.h.loadout.push("swarm", "post_board"); // Pi restores the saved system patch first.
  y.branch.push(...path);
  await y.event("session_start", { reason: "reload" });
  assert.equal(y.state().goal, "original");
  assert.ok(!y.h.loadout.includes("swarm"));
  const id = y.branch[0].data.id;
  y.branch[0].data.id = "../../outside";
  assert.equal(restoreBoard(y.ctx), undefined);
  y.branch[0].data.id = id;
  y.branch.at(-1)!.data.posts = [{ text: "not a post" }] as State["posts"];
  await y.event("session_tree");
  await y.command("board");
  assert.match(y.notices.at(-1)!, /No swarm/);
  assert.equal(y.messages.length + y.wakes.length + y.pools.length, 0);
});

test("RPC gets a text snapshot and can answer an approval without a TUI", async t => {
  const x = harness("rpc");
  t.after(async () => { await x.event("session_shutdown"); });
  await x.command("investigate");
  await x.call("post_board", { text: "Latest findings" });
  x.h.pending = 1;
  x.pools[0].changed();
  assert.match(x.notices.at(-1)!, /swarm answer/);
  await x.command("board");
  assert.match(x.notices.at(-1)!, /Latest findings/);
  assert.match(x.notices.at(-1)!, /swarm answer/);
  await x.command("answer");
  assert.equal(x.h.answered, 1);
  assert.equal(x.views.length, 0);
});
