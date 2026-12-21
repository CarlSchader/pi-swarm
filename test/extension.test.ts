import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import {
  createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager,
  type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext, type ExtensionToolContext, type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import extension from "../src/index.ts";
import { remember } from "../src/resume.ts";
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
    signal: undefined as AbortSignal | undefined, disposing: undefined as Promise<void> | undefined,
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
    get signal() { return h.signal; },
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
      async dispose() { h.disposed++; await h.disposing; }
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
    if (name === "agent_settled") {
      h.signal = undefined;
      h.idle = true;
    }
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

test("only an explicit task or verified resume opts in; the existing /agents command stays intact", async () => {
  const x = harness("tui", ["agents"]);
  await x.event("session_start");
  assert.equal(x.commands.has("agents"), false);
  const command = x.commands.get("swarm")!;
  assert.match(command.description!, /quota heavy/i);
  assert.deepEqual(await command.getArgumentCompletions!("b"), [{ value: "board", label: "board" }]);
  assert.deepEqual(await command.getArgumentCompletions!("rec"), [{ value: "recover", label: "recover" }]);
  await x.command("");
  assert.match(x.notices[0], /\/swarm <task>.*\/swarm recover/);
  for (const args of ["recover team", "recover\n--force", "Recover"]) {
    await x.command(args);
    assert.match(x.notices.at(-1)!, /Usage: \/swarm recover/);
  }
  await x.command("recover");
  assert.match(x.notices.at(-1)!, /No saved swarm/);
  await x.command("board");
  await x.command("agents");
  await x.command("resume");
  assert.match(x.notices.at(-1)!, /No saved swarm/);
  await x.command("join remote-id");
  assert.match(x.notices.at(-1)!, /not supported.*local/i);
  assert.equal(x.shortcuts.has("ctrl+k"), false);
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
  await x.command("resume");
  assert.match(x.notices.at(-1)!, /Already connected/);
  await x.command("join remote-id");
  assert.match(x.notices.at(-1)!, /not supported.*local/i);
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

for (const accounting of [true, false]) {
  test(`workers report results ${accounting ? "with" : "without"} pi.appendUsage`, async t => {
    const x = harness();
    t.after(async () => { await x.event("session_shutdown"); });
    if (!accounting) Reflect.deleteProperty(x.pi, "appendUsage");
    const record: Usage = {
      kind: "swarm", note: "qa", provider: "local", model: "primary",
      usage: { input: 10, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 13,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    };
    x.h.run = async () => {
      x.pools[0].usage(record);
      return "Tests passed";
    };
    await x.command("check");
    await x.add("qa");
    await setImmediate();
    assert.equal(x.state().members.find(m => m.name === "qa")?.state, "waiting", x.notices.join("\n"));
    assert.equal(x.state().posts.at(-1)?.text, "@coordinator Tests passed");
    assert.deepEqual(x.usage, accounting ? [record] : []);
  });
}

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

test("TUI interruption leaves the same team connected for late results, DMs and follow-ups", async t => {
  const x = harness();
  t.after(async () => { await x.event("session_shutdown"); });
  let finish!: (text: string) => void;
  x.h.run = () => new Promise(resolve => { finish = resolve; });
  await x.command("check");
  await x.event("agent_start");
  await x.add("qa");
  await setImmediate();
  const state = x.state();
  const view = x.views[0];
  const lead = state.members.find(m => m.role === "coordinator")!;
  const [worker, , signal] = x.runs[0];
  assert.equal(lead.state, "working");
  await x.event("agent_settled", { aborted: true });
  assert.equal(lead.state, "waiting");
  assert.equal(worker.state, "working");
  assert.ok(!signal.aborted && !state.stopped && !state.done);
  assert.equal(view.connected?.(), true);
  assert.equal(x.h.disposed + x.h.closed, 0);
  assert.match(x.notices.at(-1)!, /still connected.*workers may continue.*\/swarm stop/i);
  assert.ok(await x.event("tool_call", { toolName: "edit" }));
  assert.equal(x.messages.length, 1);
  assert.equal(x.wakes.length, 0);

  assert.deepEqual(await x.input("@qa private follow-up"), { action: "handled" });
  x.h.run = async () => undefined;
  finish("late result");
  await setImmediate();
  assert.equal(x.runs[1][0], worker);
  assert.match(x.runs[1][1], /private follow-up/);
  assert.equal(x.wakes.length, 1);
  assert.match(String(x.wakes[0][0].content), /late result/);
  assert.deepEqual(x.wakes[0][1], { triggerTurn: true });
  await x.event("agent_start");
  // The cancelled turn no longer owes a reply. Only the queued follow-up should restart Pi.
  assert.equal((await x.call("swarm_wait")).terminate, true);
  await x.command("check again");
  assert.equal(x.messages.length, 1);
  await x.event("agent_settled", { aborted: true });
  await setImmediate();
  assert.equal(x.messages[1][0].content, "/swarm check again");
  assert.deepEqual(x.messages[1][1], { triggerTurn: true });
  assert.equal(x.state(), state);
  assert.equal(x.pools.length, 1);
  await x.command("stop");
  assert.ok(state.stopped && !view.connected?.());
});

test("pending and mid-interrupt reports wake the TUI coordinator exactly once after idle", async t => {
  const x = harness();
  t.after(async () => { await x.event("session_shutdown"); });
  await x.command("check");
  await x.event("agent_start");
  await x.add("qa");
  await setImmediate();
  const tools = x.runs[0][3];
  tools.post("@coordinator before Esc");
  await setImmediate();
  x.h.signal = AbortSignal.abort();
  tools.post("@coordinator during Esc");
  await setImmediate();
  const boundary = { entries: [], outcome: "completed" };
  assert.equal(await x.event("turn_end", boundary), undefined);
  assert.equal(x.wakes.length, 0);
  await x.event("agent_settled", { aborted: true });
  assert.equal(x.wakes.length, 0);
  tools.post("@coordinator after Esc");
  await setImmediate();
  assert.equal(x.wakes.length, 1);
  assert.deepEqual(String(x.wakes[0][0].content).match(/\w+ Esc/g), ["before Esc", "during Esc", "after Esc"]);
  assert.deepEqual(x.wakes[0][1], { triggerTurn: true });
  await x.event("agent_start");
  assert.equal(await x.event("turn_end", boundary), undefined);
  await x.event("agent_settled", { aborted: false });
  assert.equal(x.wakes.length, 1);
  assert.equal(x.messages.length, 1);
});

test("TUI interruption alone neither triggers a stall wake nor unlocks a final report", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const x = harness();
  t.after(async () => { await x.event("session_shutdown"); });
  await x.command("check");
  await x.event("agent_start");
  await x.add("qa");
  await setImmediate();
  await x.event("agent_settled", { aborted: true });
  t.mock.timers.tick(240_000);
  await setImmediate();
  assert.equal(x.wakes.length, 0);
  assert.equal(x.messages.length, 1);

  await x.command("wrap up");
  await x.event("agent_start");
  await x.manage("finish", { summary: "Checked" });
  await x.event("agent_settled", { aborted: true });
  assert.ok(x.state().done && !x.state().stopped);
  await assert.rejects(x.call("read_board"), /Report results only/);
  assert.equal(x.messages.length, 2);
  assert.equal(x.wakes.length, 0);
  await x.command("verify again");
  await setImmediate();
  await x.manage("status");
});

test("Pi TUI can abort then navigate the tree before a queued swarm follow-up starts", { timeout: 10_000 }, async t => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-swarm-tree-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const faux = fauxProvider({ api: "offline", models: [{ id: "lead" }] });
  let started!: () => void;
  const streaming = new Promise<void>(resolve => { started = resolve; });
  faux.setResponses([async (_ctx, options) => {
    started();
    await new Promise<void>(resolve => options!.signal!.addEventListener("abort", () => resolve(), { once: true }));
    return fauxAssistantMessage("aborted");
  }, fauxAssistantMessage("unexpected follow-up")]);
  const settingsManager = SettingsManager.inMemory();
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir: cwd, settingsManager, noExtensions: true, noSkills: true, noContextFiles: true,
    extensionFactories: [pi => { pi.registerProvider(faux.provider); extension(pi); }],
  });
  await resourceLoader.reload();
  const sessionManager = SessionManager.inMemory(cwd);
  const target = sessionManager.appendCustomEntry("before-swarm", {});
  const { session } = await createAgentSession({
    cwd, agentDir: cwd, model: faux.getModel(), settingsManager, resourceLoader, sessionManager,
  });
  t.after(() => session.dispose());
  const unused = async () => assert.fail("Unexpected session action");
  await session.bindExtensions({
    mode: "tui", uiContext: session.extensionRunner.getUIContext(),
    commandContextActions: {
      waitForIdle: () => session.waitForIdle(), // The SDK default is a no-op, unlike the TUI.
      newSession: unused, fork: unused, navigateTree: unused, switchSession: unused, reload: unused,
    },
  });
  await session.modelRuntime.setRuntimeApiKey("faux", "unused");
  await session.prompt("/swarm check");
  assert.ok(session.isStreaming);
  await streaming;
  await session.prompt("/swarm queued follow-up");
  await session.abort();
  assert.equal((await session.navigateTree(target)).cancelled, false);
  await setImmediate();
  assert.equal(faux.state.callCount, 1);
  assert.ok(!session.getActiveToolNames().includes("swarm"));
  assert.ok(sessionManager.getEntries().some(e => e.type === "custom" && (e.data as State)?.stopped));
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

test("the coordinator only uses shells enabled by Pi, including after queued steering", async t => {
  const x = harness();
  t.after(async () => { await x.event("session_shutdown"); });
  x.h.loadout.push("powershell", "write");
  await x.command("investigate");
  assert.deepEqual(x.pools[0].tools, ["read", "edit", "powershell", "write"]);
  const gate = (toolName: string) => x.event("tool_call", { toolName });
  assert.equal(await gate("powershell"), undefined);
  for (const name of ["bash", "edit", "write", "Agent"]) assert.ok(await gate(name), name);
  await x.call("post_message", { text: "[done] Checked" });
  assert.ok(await gate("powershell"));
  x.h.loadout = x.h.loadout.filter(name => name !== "powershell");
  await x.event("message_end", { message: { role: "user", content: "more" } });
  assert.equal(await gate("read"), undefined);
  assert.ok(await gate("powershell"));
  await x.command("stop");
  assert.deepEqual(x.h.loadout, ["read", "edit", "Agent", "misc", "write"]);
});

test("finish preserves unrelated tool changes and an immutable, linearly journaled board", async t => {
  const x = harness();
  t.after(async () => { await x.event("session_shutdown"); });
  await x.command("build");
  await x.manage("title", { title: "Rebuild parser" });
  await x.add("fix", { count: 2 });
  await setImmediate();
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
  await assert.rejects(x.add("after-finish"), /Report results only/);
  await x.event("agent_settled", { aborted: false });
  assert.equal(x.h.disposed, 0);
  assert.ok(await x.event("tool_call", { toolName: "edit" }));
  assert.deepEqual(await x.event("cache_warming_decision"), { action: "stop" });
  assert.equal(x.branch.flatMap(entry => entry.data.posts).length, x.state().posts.length);
  assert.equal(x.branch[0].data.done, false);
  const history = restoreBoard(x.ctx)!;
  assert.equal(history.done, true);
  assert.equal(history.title, "Rebuild parser");
  assert.deepEqual(history.posts, x.state().posts);
  assert.deepEqual(history.cursors, x.state().cursors);
  assert.match(history.posts.at(-1)!.text, /^\[done\] All checked/);
  await x.command("stop");
  assert.deepEqual(x.h.loadout, ["read", "Agent", "misc", "later"]);
  assert.equal(x.h.disposed, 1);
  assert.equal(await x.event("tool_call", { toolName: "edit" }), undefined);
  assert.equal(await x.event("cache_warming_decision"), undefined);
  assert.equal(restoreBoard(x.ctx)!.stopped, true);
  for (const name of x.tools.keys()) await assert.rejects(x.call(name), /No active/);
});

test("parked TUI accepts private input and fresh work on the original coordinator until hard stop", async t => {
  const x = harness();
  t.after(async () => { await x.event("session_shutdown"); });
  await x.command("original");
  const state = x.state();
  const view = x.views[0];
  await x.add("author");
  await setImmediate();
  // A verifier is guidance, not a condition of completion.
  await x.manage("finish", { summary: "Checked" });
  await x.event("agent_start"); // continuation for the report is not a fresh user message
  assert.ok(state.done);
  await x.event("agent_settled", { aborted: false });
  assert.equal(view.connected?.(), true);
  assert.deepEqual(view.transcript("author"), ["author transcript"]);
  assert.deepEqual(await x.input("@Author private-marker-one"), { action: "handled" });
  view.direct("author", "private-marker-two");
  await setImmediate();
  assert.match(x.runs[1][1], /private-marker-one/);
  assert.match(x.runs[2][1], /private-marker-two/);
  assert.equal(x.wakes.length, 0);
  assert.doesNotMatch(JSON.stringify([x.branch, x.notices, x.messages]), /private-marker/);

  await x.event("before_agent_start", { messageType: "user", prompt: "more", systemPromptOptions: { sections: {} } });
  assert.equal(state.done, false);
  await x.call("post_message", { text: "[done] More checked" });
  assert.equal(state.done, true);
  await x.event("message_end", { message: { role: "user", content: "steering" } });
  assert.equal(state.done, false);
  await assert.rejects(x.call("swarm_wait"), /Reply visibly/);
  await x.call("post_board", { text: "[done] Steered" });
  await x.event("agent_settled", { aborted: false });
  await x.command("one more");
  assert.equal(state.done, false);
  assert.equal(x.messages.at(-1)![0].content, "/swarm one more");
  assert.deepEqual(x.messages.at(-1)![0].details, { id: state.id });
  assert.equal(x.state(), state);
  assert.equal(x.pools.length, 1);
  await x.call("post_message", { text: "[done] Final" });
  await x.command("stop");
  assert.equal(view.connected?.(), false);
  assert.equal(state.stopped, true);
  assert.deepEqual(await x.input("@author private-marker-three"), { action: "handled" });
  assert.match(x.notices.at(-1)!, /not sent.*stopped/i);
  await x.command("resume");
  assert.match(x.notices.at(-1)!, /stopped/i);
  assert.equal(x.pools.length, 1);
});

test("worker posts cannot unlock report-only calls before a coordinator wake is delivered", async t => {
  const x = harness();
  t.after(async () => { await x.event("session_shutdown"); });
  x.h.loadout.push("bash");
  await x.command("check");
  await x.event("agent_start");
  await x.add("qa");
  await setImmediate();
  const worker = x.runs[0][3];
  const bash = () => x.event("tool_call", { toolName: "bash" });
  const boundary = { entries: [], outcome: "completed" };
  for (const completion of ["finish", "post_message"]) {
    if (completion === "finish") await x.manage("finish", { summary: "Checked" });
    else await x.call(completion, { text: "[done] Checked" });
    worker.post("Unrelated update");
    assert.equal(x.state().done, false); // The board reopened, not the coordinator.
    assert.ok(await bash(), "sibling call");
    await assert.rejects(x.call("read_board"), /Report results only/);
    assert.equal(await x.event("turn_end", boundary), undefined);
    worker.post("@coordinator new evidence");
    await setImmediate();
    assert.ok(await bash(), "pending wake during report");
    assert.match(JSON.stringify(await x.event("agent_before_settle", boundary)), /new evidence/);
    assert.equal(await bash(), undefined);
    await x.manage("status");
  }
});

test("finish does not lose a pending report, a queued task or a later worker wake", async t => {
  const x = harness();
  t.after(async () => { await x.event("session_shutdown"); });
  let finish!: (text: string) => void;
  x.h.run = () => new Promise(resolve => { finish = resolve; });
  await x.command("start");
  await x.event("agent_start");
  await x.add("author");
  await setImmediate();
  const [, , signal, tools] = x.runs[0];
  tools.post("@coordinator pending");
  await setImmediate();
  await x.command("queued follow-up");
  await x.manage("finish", { summary: "early finish" });
  assert.ok(x.state().done && !signal.aborted);
  const boundary = { entries: [], outcome: "completed" };
  const result = await x.event("turn_end", boundary);
  assert.match(JSON.stringify(result), /pending.*queued follow-up/);
  assert.equal(x.state().done, false);
  assert.equal(await x.event("agent_before_settle", boundary), undefined);
  await x.call("post_message", { text: "[done] final" });
  await x.event("agent_settled", { aborted: false });
  assert.ok(!signal.aborted && x.state().done);
  assert.equal(x.wakes.length, 0);
  tools.post("@coordinator late result");
  finish("finished");
  await setImmediate();
  assert.equal(x.state().done, false);
  assert.equal(x.wakes.length, 1);
  assert.match(String(x.wakes[0][0].content), /late result/);
  await x.command("not delivered");
  await x.command("cancel");
  await x.event("agent_settled", { aborted: true });
  assert.equal(x.messages.length, 1);
  assert.equal(x.wakes.length, 1);
});

test("worker management binds identity, validates scoped models and removes only owned targets", async t => {
  const x = harness();
  t.after(async () => { await x.event("session_shutdown"); });
  await x.command("research");
  await x.manage("channel", { op: "create", channel: "docs", topic: "docs only" });
  await x.add("author", { readOnly: true, channels: ["docs"], model: "other/family/second" });
  await x.add("peer");
  await setImmediate();
  const manage = x.runs[0][3].manage!;
  for (const action of ["title", "finish"] as const) {
    await assert.rejects(manage({ action, title: "not allowed", summary: "not allowed" }), /coordinator/i);
  }
  for (const target of ["coordinator", "peer"]) {
    await assert.rejects(manage({ action: "model", name: target, model: "local/primary" }));
    await assert.rejects(manage({ action: "kill", target }));
    await assert.rejects(manage({ action: "add", name: "bad", brief: "bad", fork: target }));
  }
  await assert.rejects(manage({ action: "add", name: "bad", brief: "bad", forkFrom: "/tmp/session" }));
  await assert.rejects(x.manage("model", { name: "@coordinator", model: "other/family/second" }), /\/model/);
  await assert.rejects(x.manage("model", { model: "other/family/second" }), /\/model/);
  await assert.rejects(x.manage("kill", { target: "author", all: true }), /single target/);
  for (const model of ["local/excluded", "local/unavailable"]) {
    await assert.rejects(manage({ action: "model", model }), /scope/i);
    await assert.rejects(manage({ action: "add", name: "bad", brief: "bad", model }), /scope/i);
    assert.doesNotMatch(await manage({ action: "models" }), /excluded|unavailable/);
  }
  assert.deepEqual(x.removed, []);
  await manage({ action: "add", name: "help", n: 2, brief: "index docs", readOnly: false, workspace: "branch" });
  await setImmediate();
  const helpers = x.state().members.filter(m => m.owner === "author");
  assert.deepEqual(helpers.map(m => m.name), ["help-1", "help-2"]);
  assert.ok(helpers.every(m => m.readOnly && m.model === "other/family/second" && m.workspace === "branch"));
  await manage({ action: "model", model: "local/primary" }); // omitted target means self for workers
  assert.equal(x.runs[0][0].model, "local/primary");
  await x.manage("model", { name: "help-1" }); // omitted model means current Pi selection
  assert.equal(helpers[0].model, "local/primary");
  await manage({ action: "model", target: "help-2", model: "local/primary" });
  assert.equal(helpers[1].model, "local/primary");
  await manage({ action: "kill", name: "help-1" });
  await manage({ action: "kill", target: "all" });
  assert.deepEqual(x.removed, ["help-1", "help-2"]);
  await x.add("replacement", { fork: "help-1" });
  assert.equal(x.state().members.at(-1)!.forkFrom, "help-1");
  await x.command("stop");
  await assert.rejects(manage({ action: "add", name: "late", brief: "late" }));
});

test("coordinator forwards board selectors, channels and wait options", async t => {
  const x = harness();
  t.after(async () => { await x.event("session_shutdown"); });
  await x.command("research");
  await x.manage("channel", { op: "create", channel: "docs" });
  await x.call("post_message", { channel: "docs", text: "first note" });
  await x.call("post_board", { text: "second note" });
  const read = async (args: object) => JSON.stringify((await x.call("read_board", args)).content);
  assert.doesNotMatch(await read({ channel: "docs", since: 0 }), /second note/);
  assert.match(await read({ seqs: [2], status: true }), /@coordinator/);
  assert.doesNotMatch(await read({ seqs: [2], since: 0 }), /first note/);
  assert.match(await read({ after: 0, limit: 1 }), /first note/);
  await x.event("message_end", { message: { role: "assistant", content: [{ type: "text", text: "Checking" }] } });
  assert.ok((await x.call("swarm_wait", { since: 2, mentions_only: false })).terminate);
  assert.deepEqual(x.state().members.find(m => m.name === "coordinator")?.wait, { since: 2, mentions_only: false });
});

function savedHarness(t: TestContext, mode = "tui") {
  const cwd = mkdtempSync(join(tmpdir(), "pi-swarm-passive-"));
  const original = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(cwd, "agent");
  t.after(() => {
    if (original === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = original;
    rmSync(cwd, { recursive: true, force: true });
  });
  const x = harness(mode, [], cwd);
  const manager = SessionManager.create(cwd, join(cwd, "sessions"));
  manager.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
  Object.assign(x.ctx, { sessionManager: manager, isProjectTrusted: () => true });
  x.pi.appendEntry = (type, data) => manager.appendCustomEntry(type, data);
  return { ...x, manager };
}

test("stop on a verified passive board revokes resume without touching ordinary Pi", async t => {
  const x = savedHarness(t);
  await x.command("original");
  await x.add("author");
  await setImmediate();
  await x.manage("finish", { summary: "verified" });
  await x.event("agent_settled", { aborted: false });
  await x.event("session_shutdown");
  await x.event("session_start", { reason: "reload" });
  const posts = structuredClone(x.state().posts);
  x.h.idle = false; // unrelated non-swarm work
  await x.command("stop");
  assert.equal(x.h.aborted, false);
  assert.equal(x.pools.length, 1);
  assert.equal(x.h.disposed, 1);
  assert.equal(x.messages.length, 1);
  assert.ok(!x.h.loadout.includes("swarm"));
  assert.equal(restoreBoard(x.ctx)!.stopped, true, x.notices.join("\n"));
  await x.event("session_tree");
  x.h.idle = true;
  await x.command("resume");
  assert.match(x.notices.at(-1)!, /^This swarm was stopped.*\/swarm recover/);
  assert.deepEqual(x.state().posts, posts);
  assert.equal(x.pools.length, 1);
});

test("recover after a passive stop keeps the team and permissions but cancels pending assignments", async t => {
  const x = savedHarness(t);
  await x.command("original");
  await x.manage("channel", { op: "create", channel: "docs" });
  await x.add("author", { channels: ["docs"], workspace: "branch", readOnly: true });
  await setImmediate();
  x.h.run = async (_member, _prompt, signal, tools) => {
    tools.wait!({ mentions_only: false });
    return new Promise(resolve => signal.addEventListener("abort", () => resolve(undefined)));
  };
  await x.runs[0][3].manage!({ action: "add", name: "qa", role: "verifier", brief: "Proofread", fork: "author" });
  await setImmediate();
  await x.manage("kill", { target: "author" });
  await x.call("post_message", { text: "@qa cancelled work" });
  await x.manage("finish", { summary: "park" });
  await x.event("agent_settled", { aborted: false });
  await x.event("session_shutdown");
  await x.event("session_start");
  await x.command("recover");
  assert.match(x.notices.at(-1)!, /not stopped.*\/swarm resume/);
  await x.command("stop");
  const stopped = x.state();
  assert.deepEqual(stopped.pendingPosts, { qa: [2, 3] });
  const qa = stopped.members.at(-1)!;
  assert.ok(qa.state === "paused" && qa.wait && qa.error && qa.readOnly && qa.workspace === "branch");
  x.h.idle = false;
  await x.command("recover");
  assert.match(x.notices.at(-1)!, /Wait for Pi/);
  assert.equal(x.pools.length, 1);
  x.h.idle = true;
  x.h.loadout = ["read"];
  await x.command("recover");
  assert.match(x.notices.at(-1)!, /Swarm recovered/);
  assert.ok(stopped.stopped && x.views.at(-1)!.connected?.());
  assert.equal(x.pools[1].id, stopped.id);
  assert.deepEqual(x.pools[1].tools, ["read"]);
  const live = x.state();
  assert.deepEqual(live.posts, stopped.posts);
  assert.deepEqual(live.channels, stopped.channels);
  assert.deepEqual(live.pendingPosts, {});
  assert.equal(live.members[0].progress, undefined);
  assert.equal(live.members[2].state, "killed");
  const expected = { ...qa, state: "waiting" };
  delete expected.wait;
  delete expected.error;
  assert.deepEqual(live.members.at(-1), expected);
  assert.deepEqual(restoreBoard(x.ctx), live);
  await x.command("recover");
  assert.match(x.notices.at(-1)!, /Already connected/);
  assert.equal(x.pools.length, 2);
  x.h.run = async () => undefined;
  await x.input("@author blocked");
  await x.input("@qa fresh DM");
  await setImmediate();
  assert.equal(x.runs.length, 3);
  assert.match(x.runs[2][1], /fresh DM/);
  assert.equal(x.wakes.length, 0);
  assert.equal(x.messages.length, 1);
  await x.event("session_shutdown");
});

test("recovery cannot overlap stop or report success without saving the continuation and receipt", async t => {
  const x = savedHarness(t, "rpc");
  await x.command("original");
  await x.event("agent_settled", { aborted: false });
  let release!: () => void;
  x.h.disposing = new Promise(resolve => { release = resolve; });
  const stopping = x.command("stop");
  assert.equal(x.h.disposed, 1);
  await x.command("recover");
  assert.match(x.notices.at(-1)!, /finish disconnecting/);
  assert.equal(x.pools.length, 1);
  release();
  await stopping;
  const before = x.manager.getLeafId();
  const append = x.pi.appendEntry;
  for (const fail of [() => { throw new Error("disk full"); }, () => {}]) {
    x.pi.appendEntry = fail;
    await x.command("recover");
    assert.match(x.notices.at(-1)!, /disk full|Could not save/);
    assert.equal(x.manager.getLeafId(), before);
    assert.ok(restoreBoard(x.ctx)!.stopped && !x.h.loadout.includes("swarm"));
    assert.equal(x.h.disposed, x.pools.length);
    await assert.rejects(x.manage("status"), /No active/);
  }
  x.pi.appendEntry = append;
  await x.command("recover");
  assert.match(x.notices.at(-1)!, /Swarm recovered/);
  assert.equal(restoreBoard(x.ctx)!.stopped, false);
  assert.equal(x.messages.length, 1);
  await x.event("session_shutdown");
});

test("receipt EACCES before or after append can be retried after a session reload", {
  skip: process.platform === "win32" || process.getuid?.() === 0,
}, async t => {
  const x = savedHarness(t);
  await x.command("original");
  await x.event("agent_settled", { aborted: false });
  await x.command("stop");
  const file = x.manager.getSessionFile()!;
  const dir = join(process.env.PI_CODING_AGENT_DIR!, "swarm");
  const receipt = join(dir, readdirSync(dir)[0]);
  const before = readFileSync(file);
  const original = readFileSync(receipt);
  const reload = async () => {
    await x.event("session_shutdown");
    const manager = SessionManager.open(file);
    Object.assign(x.ctx, { sessionManager: manager });
    x.pi.appendEntry = (type, data) => manager.appendCustomEntry(type, data);
    await x.event("session_start");
  };
  for (const failAfterAppend of [false, true]) {
    const append = x.pi.appendEntry;
    try {
      if (failAfterAppend) x.pi.appendEntry = (tag, data) => { append(tag, data); chmodSync(dir, 0o500); };
      else chmodSync(dir, 0o500);
      await x.command("recover");
      assert.match(x.notices.at(-1)!, /Could not save.*EACCES.*Reload/s);
      assert.ok(!x.views.at(-1)!.connected?.() && !x.h.loadout.includes("swarm"));
    } finally { chmodSync(dir, 0o700); }
    if (!failAfterAppend) {
      assert.deepEqual(readFileSync(file), before);
      assert.deepEqual(readFileSync(receipt), original);
    }
    await reload();
    assert.equal(x.state().stopped, !failAfterAppend);
  }
  const after = readFileSync(file);
  for (let i = 0; i < 2; i++) {
    await x.command("resume");
    assert.match(x.notices.at(-1)!, /Swarm reconnected/);
    assert.equal(readFileSync(receipt).length, 64);
    assert.deepEqual(readFileSync(file), after);
    await reload();
  }
  assert.equal(x.messages.length, 1);
});

test("recover rejects an untrusted or invalid stopped roster before activating tools or workers", async t => {
  const x = savedHarness(t);
  const state = Swarm.initial("saved", "local/primary");
  state.stopped = state.done = true;
  state.members.push({ name: "parent", role: "worker", brief: "read", state: "waiting", model: "local/primary", readOnly: true },
    { name: "child", role: "worker", brief: "edit", state: "paused", model: "local/primary", owner: "parent" });
  journal(x.pi)(state);
  assert.ok(remember(x.ctx, state));
  const before = x.manager.getLeafId();
  await x.event("session_start");
  for (const trusted of [false, true]) {
    x.ctx.isProjectTrusted = () => trusted;
    await x.command("recover");
    assert.match(x.notices.at(-1)!, trusted ? /permissions/ : /trusted project/);
    assert.equal(x.manager.getLeafId(), before);
    assert.ok(x.state().stopped && !x.views.at(-1)!.connected?.() && !x.h.loadout.includes("swarm"));
    assert.equal(x.pools.length + x.messages.length + x.wakes.length, 0);
  }
});

test("non-TUI abort still stops workers and discards pending reports", async () => {
  for (const mode of ["rpc", "print", "json"]) {
    const x = harness(mode);
    await x.event("session_start");
    const running = x.command("long job");
    await x.event("agent_start");
    x.h.run = async (_member, _prompt, signal) => new Promise(resolve => {
      signal.addEventListener("abort", () => resolve(undefined), { once: true });
    });
    await x.add("running");
    await setImmediate();
    const [, , signal, tools] = x.runs[0];
    tools.post("@coordinator pending");
    await setImmediate();
    await x.event("agent_settled", { aborted: true });
    await running;
    assert.ok(signal.aborted && restoreBoard(x.ctx)?.stopped, mode);
    assert.equal(x.h.disposed, 1);
    assert.ok(!x.h.loadout.includes("swarm"));
    assert.equal(x.wakes.length, 0);
    assert.deepEqual(x.notices, []);
  }
});

test("stop, cancel, tree and shutdown abort outstanding work and invalidate old callbacks", async () => {
  for (const operation of ["stop", "cancel", "tree", "shutdown"]) {
    const x = harness();
    x.h.run = async (_member, _prompt, signal) => new Promise(resolve => {
      signal.addEventListener("abort", () => resolve(undefined), { once: true });
    });
    await x.command("long job");
    await x.event("agent_start");
    await x.add("running");
    await setImmediate();
    const [, , signal, tools] = x.runs[0];
    const source = x.views[0];
    if (operation === "stop" || operation === "cancel") {
      tools.post("@coordinator pending");
      await setImmediate();
      await x.command(operation);
      assert.ok(x.h.aborted);
      await x.event("agent_settled", { aborted: true });
      assert.ok(x.state().stopped);
      assert.equal(x.wakes.length, 0);
      assert.deepEqual(x.notices, ["Swarm stopped."]);
    } else await x.event(`session_${operation}`);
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
  assert.equal(x.views.at(-1)!.connected?.(), false);
  assert.deepEqual(await x.input("@first private-marker"), { action: "handled" });
  assert.match(x.notices.at(-1)!, /not sent.*\/swarm resume/i);
  await assert.rejects(x.add("intruder"), /No active/);
  const y = harness();
  y.h.loadout.push("swarm", "post_board", "post_message"); // Pi restores the saved system patch first.
  y.branch.push(...path);
  await y.event("session_start", { reason: "reload" });
  assert.equal(y.state().goal, "original");
  for (const name of y.tools.keys()) assert.ok(!y.h.loadout.includes(name));
  await y.command("resume");
  assert.match(y.notices.at(-1)!, /trusted|verify/i);
  const count = y.branch.length;
  await y.command("stop");
  assert.equal(y.branch.length, count, "do not authorize a copied journal by stopping it");
  assert.deepEqual(await y.input("@FIRST private-marker", "rpc"), { action: "handled" });
  assert.doesNotMatch(JSON.stringify([x.branch, x.notices, y.notices]), /private-marker/);
  const id = y.branch[0].data.id;
  y.branch[0].data.id = "../../outside";
  assert.equal(restoreBoard(y.ctx), undefined);
  y.branch[0].data.id = id;
  y.branch.at(-1)!.data.posts = [{ text: "not a post" }] as State["posts"];
  await y.event("session_tree");
  await y.command("board");
  assert.match(y.notices.at(-1)!, /No swarm/);
  await y.command("resume");
  assert.match(y.notices.at(-1)!, /No saved swarm/);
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
