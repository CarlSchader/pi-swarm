import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { json, text } from "node:stream/consumers";
import test, { type TestContext } from "node:test";

const root = dirname(import.meta.dirname);
const pi = join(root, "node_modules/.bin/pi");
type Reply = string | [string, object];
const add: Reply = ["swarm", { action: "add", name: "qa", role: "verifier", brief: "Check the file", model: "local/review" }];
const park: Reply = ["swarm_wait", {}];

// A local scripted completions endpoint; no credentials, user configuration, or external calls.
async function run(t: TestContext, mode: "print" | "json", task: string, lead: Reply[], review: Reply[] = []) {
  const home = mkdtempSync(join(tmpdir(), "pi-swarm-headless-"));
  const requests: { model: string; history: string }[] = [];
  const server = createServer(async (req, res) => {
    const { model, messages } = await json(req) as { model: string; messages: unknown[] };
    requests.push({ model, history: JSON.stringify(messages) });
    const reply = (model === "lead" ? lead : review).shift();
    if (reply === "interrupt") {
      child.kill("SIGINT"); // Keep this worker request outstanding until Pi aborts it.
      return;
    }
    if (reply === undefined) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "scripted model error" } }));
      return;
    }
    const tool_calls = typeof reply === "string" ? [] : [{
      index: 0, id: `call_${requests.length}`, type: "function",
      function: { name: reply[0], arguments: JSON.stringify(reply[1]) },
    }];
    const delta = { role: "assistant", content: typeof reply === "string" ? reply : "", tool_calls };
    const choices = [{ index: 0, delta, finish_reason: tool_calls.length ? "tool_calls" : "stop" }];
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(`data: ${JSON.stringify({ choices })}\n\ndata: [DONE]\n\n`);
  });
  t.after(() => {
    server.close();
    server.closeAllConnections();
    rmSync(home, { recursive: true, force: true });
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  writeFileSync(join(home, "models.json"), JSON.stringify({ providers: { local: {
    api: "openai-completions", baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: "unused",
    models: [{ id: "lead" }, { id: "review" }],
  } } }));
  const child = spawn(pi, [
    ...(mode === "print" ? ["-p"] : ["--mode", "json"]), "--model", "local/lead", "--no-session",
    "--no-approve", "--no-context-files", "--no-skills", "--no-extensions", "-e", root,
    "-e", join(import.meta.dirname, "fixtures/headless.ts"), `/swarm ${task}`,
  ], {
    cwd: home, stdio: ["ignore", "pipe", "pipe"], timeout: 12_000,
    env: { HOME: home, TMPDIR: home, PATH: dirname(process.execPath),
      PI_CODING_AGENT_DIR: home, PI_SWARM_PI: pi, PI_OFFLINE: "1" },
  });
  const [stdout, stderr, [code, signal]] = await Promise.all([text(child.stdout), text(child.stderr), once(child, "close")]);
  assert.equal(signal, null, stderr);
  return { stdout, stderr, code, requests };
}

for (const mode of ["print", "json"] as const) {
  test(`${mode} waits through a parked coordinator, a denied worker prompt, finish and queued work`, async t => {
    const result = await run(t, mode, "check", [add, park, ["swarm", { action: "finish", summary: "Access denied" }],
      "Draft report", "Final report"], [["read", { path: "models.json" }], "Permission unavailable"]);
    assert.equal(result.code, 0, result.stderr);
    const lead = result.requests.filter(r => r.model === "lead");
    const workers = result.requests.filter(r => r.model === "review");
    assert.equal(lead.length, 5, result.stderr);
    assert.doesNotMatch(lead[0].history, /\/swarm board|Alt\+S/i);
    assert.match(workers[1].history, /Fixture permission denied/);
    assert.match(lead[2].history, /Permission unavailable/);
    assert.match(lead[4].history, /One more check/);
    if (mode === "print") assert.equal(result.stdout.trim(), "Final report");
    else {
      const events = result.stdout.trim().split("\n").map(line => JSON.parse(line));
      assert.equal(events.at(-1).type, "agent_settled");
      assert.equal(events.findLast(e => e.type === "message_end").message.content[0].text, "Final report");
    }
  });
}

test("headless help and board make no model requests", async t => {
  const help = await run(t, "print", "help", []);
  assert.match(help.stdout, /quota heavy/i);
  const board = await run(t, "json", "board", []);
  assert.match(board.stdout, /No swarm on this branch/);
  assert.equal(help.requests.length + board.requests.length, 0);
});

test("print exits on plain replies, impossible waits, provider failures, and interrupts while parked", async t => {
  const reply = await run(t, "print", "check", ["Need a project first"]);
  assert.equal(reply.stdout.trim(), "Need a project first");
  const idle = await run(t, "print", "check", [park]);
  assert.equal(idle.code, 1);
  assert.match(idle.stderr, /no workers are running/i);
  const silent = await run(t, "print", "check", [add, park], [park]);
  assert.equal(silent.code, 1);
  assert.match(silent.stderr, /no workers are running/i);
  // Fail the coordinator's next request with a worker still in flight.
  const error = await run(t, "print", "check", [add], [park]);
  assert.equal(error.code, 1);
  assert.match(error.stderr, /scripted model error/);
  const abort = await run(t, "print", "check", [add, park], ["interrupt"]);
  assert.equal(abort.code, 1);
  assert.match(abort.stderr, /Swarm interrupted/);
});
