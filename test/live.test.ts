import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter, on, once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { json } from "node:stream/consumers";
import test from "node:test";
import { pathToFileURL } from "node:url";
import type { Member } from "../src/types.ts";

const root = dirname(import.meta.dirname);
const pi = join(root, "node_modules/.bin/pi");

interface Completion {
  model: string;
  messages: { content: unknown }[];
  tools: { function: { name: string } }[];
}

test("/swarm: cancellation, parallel Pi sessions, private resume, queued wake and tool restoration", {
  timeout: 40_000, skip: process.platform === "win32" && "requires POSIX process groups",
}, async t => {
  const server = createServer();
  const requests = on(server, "request", { signal: t.signal });
  const home = mkdtempSync(join(tmpdir(), "pi-swarm-live-"));
  let stop: (() => Promise<void>) | undefined;
  t.after(async () => {
    server.close();
    server.closeAllConnections();
    try { await stop?.(); }
    finally { rmSync(home, { recursive: true, force: true }); }
  });

  await once(server.listen(0, "127.0.0.1"), "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const cwd = join(home, "project");
  const agent = join(home, "agent");
  mkdirSync(cwd);
  mkdirSync(agent);
  writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { local: {
    api: "openai-completions", baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: "unused",
    models: ["lead", "author", "review"].map(id => ({ id })),
  } } }));

  // Worker Pis lead separate process groups. Observe only this coordinator's real
  // spawns and retire their IDs on close, without scanning the host process table.
  const tracker = join(home, "track-workers.mjs");
  writeFileSync(tracker, `
    import { subscribe } from "node:diagnostics_channel";
    subscribe("child_process", ({ process: worker }) => worker.once("spawn", () => {
      if (worker.spawnfile !== process.env.PI_SWARM_PI || !worker.spawnargs.includes("--session-dir")) return;
      const pid = worker.pid;
      process.send({ pid, running: true });
      worker.once("close", () => process.send({ pid, running: false }));
    }));
  `);
  const groups = new Set<number>();
  const child = spawn(process.execPath, ["--import", pathToFileURL(tracker).href, pi, "--mode", "rpc",
    "--model", "local/lead", "--no-approve", "--no-context-files", "--no-skills", "--no-extensions", "-e", root], {
    cwd, detached: true, stdio: ["pipe", "pipe", "inherit", "ipc"],
    env: { HOME: home, TMPDIR: home, PATH: dirname(process.execPath),
      PI_CODING_AGENT_DIR: agent, PI_SWARM_PI: pi, PI_OFFLINE: "1" },
  });
  // The four-element stdio tuple loses Node's non-null pipe overload.
  const stdin = child.stdin!, stdout = child.stdout!;
  child.on("error", error => stdout.destroy(error));
  stdin.on("error", error => stdout.destroy(error));
  const bothTracked = new Promise<void>(resolve => {
    child.on("message", ({ pid, running }: { pid: number; running: boolean }) => {
      if (!Number.isSafeInteger(pid) || pid <= 1) return;
      if (running) groups.add(pid);
      else groups.delete(pid);
      if (groups.size === 2) resolve();
    });
  });
  function reap() {
    if (child.pid && child.exitCode === null && child.signalCode === null) groups.add(child.pid);
    for (const pid of groups) {
      try { process.kill(-pid, "SIGKILL"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
    }
    groups.clear();
  }
  const closed = new Promise<number | null>(resolve => child.once("close", resolve));
  process.once("exit", reap);
  stop = async () => {
    stdout.resume();
    stdin.end();
    const kill = setTimeout(reap, 3_000);
    const code = await closed;
    clearTimeout(kill);
    process.off("exit", reap);
    reap(); // A coordinator crash can strand workers even after its own group is gone.
    assert.equal(code, 0, "Pi did not shut down cleanly");
  };

  // Distinct local model IDs identify the caller even when requests race.
  const idle = new EventEmitter();
  let callId = 0;
  async function next(expected?: string) {
    const [request, response]: [NodeJS.ReadableStream, ServerResponse] = (await requests.next()).value;
    const { model, messages, tools } = await json(request) as Completion;
    if (expected) assert.equal(model, expected);
    const names = tools.map(tool => tool.function.name);
    const history = JSON.stringify(messages);
    if (model === "lead") assert.doesNotMatch(history, /stale-wake-marker|private (question|answer)/);
    const last = JSON.stringify(messages.at(-1)?.content);
    function reply(content: string, ...calls: [string, object][]) {
      const tool_calls = calls.map(([name, args], index) => {
        assert.ok(names.includes(name), `${model} missing ${name}: ${names}`);
        return { index, id: `call_${++callId}`, type: "function", function: { name, arguments: JSON.stringify(args) } };
      });
      const delta = { role: "assistant", content, tool_calls };
      const choices = [{ index: 0, delta, finish_reason: calls.length ? "tool_calls" : "stop" }];
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.end(`data: ${JSON.stringify({ choices })}\n\ndata: [DONE]\n\n`);
    }
    async function settle(text?: string) {
      if (text) reply(text);
      else reply("", ["swarm_wait", {}]);
      await once(idle, model, { signal: t.signal });
    }
    return { model, history, last, names, reply, settle };
  }

  // Withhold every response until the entire batch is in flight.
  async function parallel(...models: string[]) {
    const turns = await Promise.all(models.map(() => next()));
    assert.deepEqual(turns.map(r => r.model).sort(), models.sort());
    return Object.fromEntries(turns.map(r => [r.model, r]));
  }

  let stopping = false;
  function prompt(message: string, id?: string) {
    stdin.write(JSON.stringify({ type: "prompt", message, id }) + "\n");
  }

  async function scenario() {
    // Abort a blocked coordinator with a wake pending. It must not reach the next swarm.
    prompt("/swarm Check cancellation");
    const first = await next("lead");
    first.reply("", ["swarm", { action: "add", name: "review", brief: "Check status", model: "local/review" }]);
    const blocked = await parallel("lead", "review");
    blocked.review.reply("", ["post_board", { text: "@coordinator stale-wake-marker" }]);
    const ack = await next("review");
    assert.match(ack.last, /Posted #2 to @coordinator/);
    await ack.settle();
    stopping = true;
    const stopped = Promise.all([once(idle, "stopped"), once(idle, "lead")]);
    prompt("/swarm stop", "stop");
    await stopped;
    stopping = false;

    prompt("/swarm Check the build");
    const start = await next("lead");
    assert.match(start.last, /Check the build/);
    assert.ok(!start.names.includes("bash"));
    start.reply("", ["swarm", { action: "add", name: "author", brief: "Run tests", model: "local/author" }],
      ["swarm", { action: "add", name: "review", role: "verifier", brief: "Check results", model: "local/review" }]);

    const { author, lead, review } = await parallel("author", "lead", "review");
    await bothTracked; // IPC and HTTP can arrive in either order.
    assert.ok(!author.names.includes("swarm"));
    assert.match(author.last, /Run tests/);
    assert.match(review.last, /Check results/);
    author.reply("", ["post_board", { text: "Build green", progress: "done" }]);
    const posted = await next("author");
    assert.match(posted.last, /Posted #3/);
    await posted.settle();

    prompt("@author private question");
    const resumed = await next("author");
    assert.match(resumed.history, /Posted #3/);
    assert.match(resumed.last, /private question/);
    await resumed.settle("private answer");

    review.reply("", ["read_board", { after: 0 }]);
    const read = await next("review");
    assert.match(read.last, /Build green/);
    assert.doesNotMatch(read.history, /private (question|answer)/);
    read.reply("", ["post_board", { text: "@coordinator Checks confirmed", progress: "verified" }]);
    const verified = await next("review");
    assert.match(verified.last, /Posted #4 to @coordinator/);
    await verified.settle();

    // The mention was posted while the coordinator was still streaming.
    lead.reply("Run /swarm board to follow progress.", ["swarm_wait", {}]);
    const wake = await next("lead");
    assert.match(wake.last, /Checks confirmed/);
    wake.reply("", ["swarm", { action: "finish", summary: "Build verified" }]);
    const report = await next("lead");
    assert.ok(!report.names.some(name => ["bash", "edit", "write"].includes(name)));
    await report.settle("All checks passed.");

    prompt("What is a symlink?", "ordinary");
    const ordinary = await next("lead");
    assert.match(ordinary.last, /What is a symlink/);
    assert.deepEqual(ordinary.names.sort(), ["bash", "edit", "read", "write"]);
    await ordinary.settle("A link to another path.");
    prompt("/swarm board");
  }

  async function observe() {
    let pending = "";
    for await (const chunk of stdout.setEncoding("utf8").iterator({ destroyOnReturn: false })) {
      const lines = (pending + chunk).split("\n");
      pending = lines.pop()!;
      for (const line of lines) {
        const event = JSON.parse(line);
        if (event.type === "response") {
          assert.ok(event.success, event.error);
          assert.equal(event.data.disposition, event.id === "ordinary" ? "started" : "handled");
          if (event.id === "stop") idle.emit("stopped");
        }
        if (event.type === "extension_error" || event.isError) assert.fail(line);
        if (event.message?.errorMessage && !(stopping && event.message.stopReason === "aborted")) assert.fail(line);
        if (event.type === "entry_appended") {
          const members: Member[] = event.entry.data?.members ?? [];
          for (const m of members) if (m.state === "waiting") idle.emit(m.name);
        }
        if (event.type === "agent_settled") {
          assert.equal(event.aborted, stopping);
          idle.emit("lead");
        }
        if (event.type !== "extension_ui_request" || event.method !== "notify") continue;
        assert.equal(event.notifyType ?? "info", "info", event.message);
        if (!event.message.startsWith("Swarm:")) continue;
        assert.match(event.message, /\(done\).*5 posts/);
        assert.match(event.message, /@author: Build green/);
        assert.match(event.message, /@review: @coordinator Checks confirmed/);
        assert.match(event.message, /@coordinator: Build verified/);
        assert.doesNotMatch(event.message, /private (question|answer)/);
        return;
      }
    }
    assert.fail("Pi exited before reporting the completed board");
  }
  await Promise.all([observe(), scenario()]);
});
