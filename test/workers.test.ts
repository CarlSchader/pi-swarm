import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { BoardTools, Member } from "../src/types.ts";
import type { UsageRecord } from "../src/worker-rpc.ts";
import { capturePolicy, Workers } from "../src/workers.ts";

const worker: Member = { name: "api", role: "worker", state: "working", model: "faux/first", brief: "Check API" };
const board: BoardTools = { post: () => "posted", read: () => "no posts", status: () => "current roster" };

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

test("a killed worker can be forked into a read-only isolated verifier with a separate recording", async t => {
  const { workers, signal, cwd, notifications } = setup(t);
  mkdirSync(join(cwd, ".pi/extensions"), { recursive: true });
  writeFileSync(join(cwd, ".pi/extensions/untrusted.ts"), "export default () => process.exit(3)");
  const first = JSON.parse((await workers.run(worker, "/not-a-command", signal, board))!);
  assert.equal(first.identity, true);
  assert.equal(first.cwd, cwd);
  assert.equal(first.trusted, false);
  assert.equal(first.thinking, "high");
  assert.deepEqual(first.tools, ["bash", "edit", "post_board", "read", "read_board", "status", "swarm_wait"]);
  await workers.remove(worker.name);
  const child = { ...worker, role: "verifier" as const, name: "check", forkFrom: "api", readOnly: true, isolated: true };
  const next = JSON.parse((await workers.run(child, "verify", signal, board))!);
  assert.equal(next.identity, true);
  assert.equal(next.requests.length, 2);
  assert.match(next.requests[0], /not-a-command/);
  assert.notEqual(next.cwd, cwd);
  assert.deepEqual(next.tools, ["post_board", "read", "read_board", "status", "swarm_wait"]);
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
  assert.deepEqual(result.tools, ["post_board", "read_board", "status", "swarm_wait"]);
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
