import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { copyFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { json, text } from "node:stream/consumers";
import test, { type TestContext } from "node:test";

const root = dirname(import.meta.dirname);
const pi = join(root, "node_modules/.bin/pi");
type Call = [string, object];
type Reply = string | Call | Call[];
type Step = Reply | (() => Reply | Promise<Reply>);
const add: Reply = ["swarm", { action: "add", name: "qa", role: "verifier", brief: "Check the file", model: "local/review" }];
const park: Reply = ["swarm_wait", {}];

// A local scripted completions endpoint; no credentials, user configuration, or external calls.
async function run(t: TestContext, mode: "print" | "json", task: string, lead: Step[], review: Step[] = [],
  resume?: "saved" | "trusted-copy", ...flags: string[]) {
  const home = mkdtempSync(join(tmpdir(), "pi-swarm-headless-"));
  let interrupt: () => void;
  const requests: { model: string; history: string; tools: string[] }[] = [];
  const server = createServer(async (req, res) => {
    const { model, messages, tools = [] } = await json(req) as {
      model: string; messages: unknown[]; tools?: { function: { name: string } }[];
    };
    requests.push({ model, history: JSON.stringify(messages), tools: tools.map(tool => tool.function.name) });
    const step = (model === "lead" ? lead : review).shift();
    const reply = typeof step === "function" ? await step() : step;
    if (reply === "interrupt") {
      interrupt(); // Keep this worker request outstanding until Pi aborts it.
      return;
    }
    if (reply === undefined) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "scripted model error" } }));
      return;
    }
    const calls = typeof reply === "string" ? [] : Array.isArray(reply[0]) ? reply as Call[] : [reply as Call];
    const tool_calls = calls.map(([name, args], index) => ({
      index, id: `call_${requests.length}_${index}`, type: "function",
      function: { name, arguments: JSON.stringify(args) },
    }));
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
  // Pi migrates JSONL files out of the agent root on startup. Keep the resume path stable.
  const file = join(home, "saved", "prior.jsonl");
  async function launch(command: string, session = file) {
    const child = spawn(pi, [
      ...(mode === "print" ? ["-p"] : ["--mode", "json"]), "--model", "local/lead",
      ...(resume ? ["--session", session] : ["--no-session"]),
      resume === "trusted-copy" ? "--approve" : "--no-approve", "--no-context-files", "--no-skills", "--no-extensions", "-e", root,
      "-e", join(import.meta.dirname, "fixtures/headless.ts"), ...flags, `/swarm ${command}`,
    ], {
      cwd: home, stdio: ["ignore", "pipe", "pipe"], timeout: 12_000,
      env: { HOME: home, TMPDIR: home, PATH: dirname(process.execPath),
        PI_CODING_AGENT_DIR: home, PI_SWARM_PI: pi, PI_OFFLINE: "1" },
    });
    interrupt = () => child.kill("SIGINT");
    const [stdout, stderr, [code, signal]] = await Promise.all([text(child.stdout), text(child.stderr), once(child, "close")]);
    assert.equal(signal, null, stderr);
    return { stdout, stderr, code, requests, home };
  }
  if (resume) {
    lead.unshift("Unrelated prior answer");
    const prior = await launch("Saved project");
    assert.equal(prior.stdout.trim(), "Unrelated prior answer", prior.stderr);
    assert.ok(existsSync(file));
    requests.length = 0;
    if (resume === "trusted-copy") {
      const copy = join(home, "saved", "copy.jsonl");
      copyFileSync(file, copy);
      return launch(task, copy);
    }
  }
  return launch(task);
}

for (const mode of ["print", "json"] as const) {
  test(`${mode} returns the final report after post_message completion`, async t => {
    const result = await run(t, mode, "check", [["post_message", { text: "[done] No changes" }], "Final report"]);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.requests.length, 2);
    assert.ok(!result.requests[1].tools.includes("write"));
    if (mode === "print") assert.equal(result.stdout.trim(), "Final report");
    else assert.match(result.stdout, /\[done\] No changes[\s\S]*Final report/);
  });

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

test("a worker post mid-report cannot authorize a hidden shell call", async t => {
  const events = new EventEmitter();
  const reporting = once(events, "reporting");
  const posted = once(events, "posted");
  const result = await run(t, "print", "check", [
    add, ["swarm", { action: "finish", summary: "Checked" }],
    async () => {
      events.emit("reporting");
      await posted; // Hold the model response until the worker has its post receipt.
      return ["bash", { command: "printf late" }];
    },
    "Final report",
  ], [
    async () => { await reporting; return ["post_message", { text: "Unrelated update" }]; },
    () => { events.emit("posted"); return park; },
  ]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.requests.filter(r => r.model === "review")[1].history, /Posted #3/);
  const [, , report, retry] = result.requests.filter(r => r.model === "lead");
  assert.deepEqual(report.tools, []);
  assert.match(retry.history, /Report results only/);
  assert.deepEqual(retry.tools, []);
});

test("a /swarm task queued at agent_end restores only enabled tools at agent_before_settle", async t => {
  const result = await run(t, "print", "check", [
    ["post_message", { text: "[done] Checked" }], "First report", ["swarm", { action: "status" }], "Final report",
  ]);
  assert.equal(result.code, 0, result.stderr);
  const [, report, follow, status] = result.requests;
  assert.deepEqual(report.tools, []);
  assert.match(follow.history, /\/swarm Check again/);
  assert.deepEqual(follow.tools.sort(), ["bash", "post_board", "post_message", "read_board", "swarm", "swarm_wait"]);
  assert.match(status.history, /check · live · 1 posts/);
});

test("disabling bash in Pi also removes it from ordinary workers", async t => {
  const result = await run(t, "print", "check", [add, park, "Done"], ["Checked"], undefined, "--tools", "-bash");
  assert.equal(result.code, 0, result.stderr);
  assert.ok(result.requests.some(r => r.model === "review" && r.tools.includes("write")));
  for (const { tools } of result.requests) assert.ok(!tools.includes("bash") && !tools.includes("powershell"));
});

test("Pi honors permission hooks and blocks shells and writes alongside finish and while reporting", async t => {
  const write: Call = ["write", { path: "forbidden", content: "no" }];
  const shell: Call = ["bash", { command: "printf denied" }];
  const result = await run(t, "print", "check", [
    shell, [["swarm", { action: "finish", summary: "No changes" }], write, shell], [write, shell], "Draft report", "Final report",
  ]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(existsSync(join(result.home, "forbidden")), false);
  const [initial, denied, report, retry, unrelated] = result.requests;
  assert.ok(initial.tools.includes("swarm") && initial.tools.includes("bash"));
  assert.match(denied.history, /Fixture shell denied/);
  for (const [index, step] of [report, retry].entries()) {
    assert.deepEqual(step.tools, []);
    assert.equal(step.history.match(/Report results only/g)?.length, 2 * (index + 1));
  }
  assert.ok(unrelated.tools.includes("write") && !unrelated.tools.includes("swarm"));
});

test("headless help and board make no model requests", async t => {
  const help = await run(t, "print", "help", []);
  assert.match(help.stdout, /quota heavy/i);
  const board = await run(t, "json", "board", []);
  assert.match(board.stdout, /No swarm on this branch/);
  const remote = await run(t, "print", "join remote-id", []);
  assert.match(remote.stdout, /not supported.*local/i);
  assert.equal(help.requests.length + board.requests.length + remote.requests.length, 0);
});

test("recover is local guidance only in print and JSON modes", async t => {
  for (const mode of ["print", "json"] as const) {
    const result = await run(t, mode, "recover", []);
    assert.match(result.stdout, /Use \/swarm recover in interactive or RPC mode/);
    assert.equal(result.requests.length, 0);
  }
});

test("resumed print info commands never replay the previous assistant answer", async t => {
  for (const [task, expected] of [["board", /Swarm: Saved project/], ["help", /quota heavy/i], ["stop", /^No active swarm\.$/]] as const) {
    const result = await run(t, "print", task, [], [], "saved");
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout.trim(), expected, result.stderr);
    assert.doesNotMatch(result.stdout, /Unrelated prior answer/);
    assert.equal(result.requests.length, 0);
  }
});

test("failed stop on a copied session in a trusted project prints only the verification error to stderr", async t => {
  const result = await run(t, "print", "stop", [], [], "trusted-copy");
  assert.equal(result.code, 1);
  assert.match(result.stderr, /Cannot verify this swarm/i);
  assert.equal(result.stdout, "");
  assert.equal(result.requests.length, 0);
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
