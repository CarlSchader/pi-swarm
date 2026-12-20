import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { BoardTools, Member } from "../src/types.ts";
import type { UsageRecord } from "../src/worker-rpc.ts";
import { Workers } from "../src/workers.ts";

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
  const options = { id, tools: ["read", "edit", "bash", "Agent", "codemode", "swarm"],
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
  const trusted = new Workers({ ...ctx, isProjectTrusted: () => true }, options);
  t.after(() => trusted.dispose());
  const reply = await trusted.run(worker, "project gate", signal, board);
  assert.match(reply!, /Project policy/);

  const original = process.argv;
  process.argv = [...original, "-ne", "-e", resolve("test/fixtures/worker-provider.ts")];
  t.after(() => { process.argv = original; });
  const cliOnly = new Workers(ctx, { ...options, tools: [] });
  t.after(() => cliOnly.dispose());
  const result = JSON.parse((await cliOnly.run({ ...worker, name: "cli" }, "inspect", signal, board))!);
  assert.deepEqual(result.tools, ["post_board", "read_board", "status", "swarm_wait"]);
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

test("wait for agent_settled, not the earlier low-level agent_end", async t => {
  const { workers, signal, usage } = setup(t);
  assert.equal(await workers.run(worker, "continue", signal, board), "final");
  assert.equal(usage.length, 2);
});

test("RPC parent can answer worker questions, including cancellation, without access to keyboard shortcuts", async t => {
  const { ctx, signal, options } = setup(t);
  const rpc = new Workers({ ...ctx, mode: "rpc", ui: {
    ...ctx.ui, select: async (_, options) => options[1], input: async () => undefined,
    editor: async (_, prefill) => `${prefill}\nline 2`,
  } }, options);
  t.after(() => rpc.dispose());
  const response = await rpc.run(worker, "questions", signal, board);
  assert.deepEqual(JSON.parse(response!), { choice: "B", edit: "prefill\nline 2" });
  assert.equal(rpc.pending(), 0);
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
