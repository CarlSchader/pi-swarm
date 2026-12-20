import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter, on, once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { json } from "node:stream/consumers";
import test from "node:test";
import type { Member } from "../src/types.ts";

const root = dirname(import.meta.dirname);
const pi = join(root, "node_modules/.bin/pi");

interface Completion {
  model: string;
  messages: { content: unknown }[];
  tools: { function: { name: string } }[];
}

test("/swarm: parallel Pi sessions, private resume, queued board wake and finish", {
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

  const child = spawn(pi, ["--mode", "rpc", "--model", "local/lead", "--no-approve", "--no-context-files",
    "--no-skills", "--no-extensions", "-e", root], {
    cwd, detached: true, stdio: ["pipe", "pipe", "inherit"],
    env: { HOME: home, TMPDIR: home, PATH: dirname(process.execPath),
      PI_CODING_AGENT_DIR: agent, PI_SWARM_PI: pi, PI_OFFLINE: "1" },
  });
  child.on("error", error => child.stdout.destroy(error));
  child.stdin.on("error", error => child.stdout.destroy(error));
  const closed = new Promise<number | null>(resolve => child.once("close", resolve));
  stop = async () => {
    child.stdout.resume();
    child.stdin.end();
    // A worker may still be blocked, even if the coordinator crashed.
    function killGroup() {
      try { if (child.pid) process.kill(-child.pid, "SIGKILL"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
    }
    const kill = setTimeout(killGroup, 3_000);
    const code = await closed;
    clearTimeout(kill);
    if (code !== 0) killGroup();
    assert.equal(code, 0, "Pi did not shut down cleanly");
  };

  // Distinct local model IDs identify the caller even when requests race.
  const parked = new EventEmitter();
  let callId = 0;
  async function next(expected?: string) {
    const [request, response]: [NodeJS.ReadableStream, ServerResponse] = (await requests.next()).value;
    const { model, messages, tools } = await json(request) as Completion;
    if (expected) assert.equal(model, expected);
    const names = tools.map(tool => tool.function.name);
    const history = JSON.stringify(messages);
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
    async function park(text?: string) {
      if (text) reply(text);
      else reply("", ["swarm_wait", {}]);
      await once(parked, model, { signal: t.signal });
    }
    return { model, history, last, names, reply, park };
  }

  function prompt(message: string) {
    child.stdin.write(JSON.stringify({ type: "prompt", message }) + "\n");
  }

  async function scenario() {
    prompt("/swarm Check the build");
    const start = await next("lead");
    assert.match(start.last, /Check the build/);
    assert.ok(!start.names.includes("bash"));
    start.reply("", ["swarm", { action: "add", name: "author", brief: "Run tests", model: "local/author" }],
      ["swarm", { action: "add", name: "review", role: "verifier", brief: "Check results", model: "local/review" }]);

    // Withhold all three responses. A serial implementation cannot reach this barrier.
    const turns = await Promise.all([next(), next(), next()]);
    assert.deepEqual(turns.map(r => r.model).sort(), ["author", "lead", "review"]);
    const { author, lead, review } = Object.fromEntries(turns.map(r => [r.model, r]));
    assert.ok(!author.names.includes("swarm"));
    assert.match(author.last, /Run tests/);
    assert.match(review.last, /Check results/);
    author.reply("", ["post_board", { text: "Build green", progress: "done" }]);
    const posted = await next("author");
    assert.match(posted.last, /Posted #3/);
    await posted.park();

    prompt("@author private question");
    const resumed = await next("author");
    assert.match(resumed.history, /Posted #3/);
    assert.match(resumed.last, /private question/);
    await resumed.park("private answer");

    review.reply("", ["read_board", { after: 0 }]);
    const read = await next("review");
    assert.match(read.last, /Build green/);
    assert.doesNotMatch(read.history, /private (question|answer)/);
    read.reply("", ["post_board", { text: "@coordinator Checks confirmed", progress: "verified" }]);
    const verified = await next("review");
    assert.match(verified.last, /Posted #4 to @coordinator/);
    await verified.park();

    // The mention was posted while the coordinator was still streaming.
    lead.reply("Run /swarm board to follow progress.", ["swarm_wait", {}]);
    const wake = await next("lead");
    assert.match(wake.last, /Checks confirmed/);
    assert.doesNotMatch(wake.history, /private (question|answer)/);
    wake.reply("", ["swarm", { action: "finish", summary: "Build verified" }]);
    const report = await next("lead");
    assert.ok(!report.names.includes("swarm"));
    assert.ok(report.names.includes("bash"));
    report.reply("All checks passed.");
  }

  async function observe() {
    let pending = "";
    for await (const chunk of child.stdout.setEncoding("utf8").iterator({ destroyOnReturn: false })) {
      const lines = (pending + chunk).split("\n");
      pending = lines.pop()!;
      for (const line of lines) {
        const event = JSON.parse(line);
        if (event.type === "response") {
          assert.ok(event.success, event.error);
          assert.equal(event.data.disposition, "handled");
        }
        if (event.type === "extension_error" || event.isError || event.message?.errorMessage) assert.fail(line);
        if (event.type === "entry_appended") {
          const members: Member[] = event.entry.data?.members ?? [];
          for (const m of members) if (m.state === "waiting") parked.emit(m.name);
        }
        if (event.type === "agent_settled") {
          assert.equal(event.aborted, false);
          prompt("/swarm board");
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
