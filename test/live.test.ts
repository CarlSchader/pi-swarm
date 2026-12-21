import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter, on, once } from "node:events";
import { linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { json } from "node:stream/consumers";
import test from "node:test";
import { pathToFileURL } from "node:url";
import type { Member } from "../src/types.ts";

const root = dirname(import.meta.dirname);
const pi = join(root, "node_modules/.bin/pi");

interface Completion {
  model: string;
  messages: { content: unknown }[];
  tools?: { function: { name: string } }[];
}

test("/swarm: cancellation, parked follow-ups, helper, saved Pi resume, privacy and hard-stop recovery", {
  timeout: 60_000, skip: process.platform === "win32" && "requires POSIX process groups",
}, async t => {
  let requestCount = 0;
  const server = createServer(() => { requestCount++; });
  const requests = on(server, "request", { signal: t.signal });
  const home = realpathSync(mkdtempSync(join(tmpdir(), "pi-swarm-live-")));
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
  // Keep the child PATH limited to Node even where /bin/bash is absent (e.g. NixOS).
  writeFileSync(join(agent, "settings.json"), JSON.stringify({ shellPath: "/bin/sh" }));
  writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { local: {
    api: "openai-completions", baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: "unused",
    models: ["lead", "author", "review", "lint"].map(id => ({ id })),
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
    "--model", "local/lead", "--approve", "--no-context-files", "--no-skills", "--no-extensions", "-e", root], {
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
    const { model, messages, tools = [] } = await json(request) as Completion;
    if (expected) assert.equal(model, expected);
    const names = tools.map(tool => tool.function.name);
    const history = JSON.stringify(messages);
    if (model === "lead") assert.doesNotMatch(history, /stale-wake-marker/);
    if (model !== "author") assert.doesNotMatch(history, /private (question|answer)/);
    assert.doesNotMatch(history, /private-undelivered/);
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
  let swarmId: string;
  let requestId = 0;
  const notices: string[] = [];
  function prompt(message: string, id?: string) {
    stdin.write(JSON.stringify({ type: "prompt", message, id }) + "\n");
  }
  async function rpc(command: object) {
    const id = `rpc-${++requestId}`;
    const done = once(idle, id, { signal: t.signal });
    stdin.write(JSON.stringify({ ...command, id }) + "\n");
    return (await done)[0];
  }
  async function handled(message: string) {
    assert.equal((await rpc({ type: "prompt", message })).disposition, "handled");
  }
  function authorRecording() {
    const dir = join(agent, "swarm", swarmId, "author");
    const files = readdirSync(dir).filter(name => name.endsWith(".jsonl"));
    assert.equal(files.length, 1);
    const history = readFileSync(join(dir, files[0]), "utf8");
    assert.equal(JSON.parse(history.split("\n", 1)[0]).id, `${swarmId}-author-worker`);
    return { file: files[0], history };
  }
  function coordinator(turn: Awaited<ReturnType<typeof next>>) {
    assert.ok(!turn.names.some(name => ["edit", "write"].includes(name)));
    for (const name of ["bash", "swarm", "swarm_wait", "post_message", "post_board", "read_board"]) assert.ok(turn.names.includes(name));
  }
  async function checkShell(turn: Awaited<ReturnType<typeof next>>) {
    turn.reply("", ["bash", { command: "printf 'shell:%s' ok" }]);
    const result = await next(turn.model);
    assert.match(result.last, /shell:ok/);
    return result;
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
    coordinator(start);
    (await checkShell(start)).reply("", ["swarm", { action: "add", name: "author", brief: "Run tests", model: "local/author" }],
      ["swarm", { action: "add", name: "review", role: "verifier", brief: "Check results", model: "local/review" }]);

    const { author, lead, review } = await parallel("author", "lead", "review");
    await bothTracked; // IPC and HTTP can arrive in either order.
    assert.ok(author.names.includes("swarm"));
    assert.match(author.last, /Run tests/);
    assert.match(review.last, /Check results/);
    (await checkShell(author)).reply("", ["post_board", { text: "Build green", progress: "done" }]);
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
    assert.deepEqual(report.names, []);
    await report.settle("All checks passed.");

    await handled("/swarm board");
    const board = notices.at(-1)!;
    assert.match(board, /\(done\).*5 posts/);
    assert.match(board, /@author: Build green/);
    assert.match(board, /@review: @coordinator Checks confirmed/);
    assert.match(board, /@coordinator: \[done\] Build verified/);
    const original = authorRecording();

    // Soft completion parks the same recorded worker and the same coordinator.
    await handled("@author private question after completion");
    const again = await next("author");
    assert.match(again.last, /private question after completion/);
    assert.match(again.history, /private answer/);
    await again.settle("private answer after completion");
    assert.equal(authorRecording().file, original.file);
    prompt("Check the syntax too", "ordinary");
    const follow = await next("lead");
    coordinator(follow);
    assert.match(follow.last, /Check the syntax too/);
    assert.match(follow.history, /All checks passed/);
    follow.reply("", ["post_message", { text: "@author Check syntax with a helper" }]);
    const followUp = await parallel("lead", "author");
    assert.match(followUp.author.history, /private answer after completion/);
    assert.match(followUp.author.last, /Check syntax with a helper/);
    await followUp.lead.settle("Checking syntax.");
    followUp.author.reply("", ["swarm", { action: "add", name: "lint", brief: "Check syntax only", readOnly: true, model: "local/lint" }]);
    const helpers = await parallel("author", "lint");
    assert.match(helpers.author.last, /@lint/);
    assert.match(helpers.lint.last, /Check syntax only/);
    assert.ok(!helpers.lint.names.some(name => ["bash", "powershell", "write", "edit"].includes(name)));
    helpers.lint.reply("", ["post_message", { text: "[done] Syntax green" }], ["swarm_wait", {}]);
    await once(idle, "lint", { signal: t.signal });
    helpers.author.reply("", ["swarm", { action: "kill", name: "lint" }]);
    const retired = await next("author");
    assert.match(retired.last, /@lint/);
    const parked = once(idle, "author", { signal: t.signal });
    retired.reply("", ["post_message", { text: "@coordinator [done] Syntax checked" }], ["swarm_wait", {}]);
    const checked = await next("lead");
    assert.match(checked.last, /Syntax checked/);
    checked.reply("", ["post_message", { text: "[done] Syntax verified" }]);
    await (await next("lead")).settle("Syntax passed.");
    await parked; // The report can arrive before the RPC worker exits and acknowledges its assignment.
    await handled("/swarm board");
    assert.match(notices.at(-1)!, /\(done\)[\s\S]*@author: .*@lint[\s\S]*\[done\] Syntax verified/);

    // Rebind a real Pi runtime to its saved file. Reading or addressing a passive
    // board cannot start workers, switch tools or forward the private text to Pi.
    const saved = await rpc({ type: "get_state" });
    assert.ok(saved.sessionFile);
    // A worker shutdown can stage the coordinator for backup before Pi reloads.
    const mirror = join(home, ".local/state/agent-session-sync/stage/pi", relative(join(agent, "sessions"), saved.sessionFile));
    mkdirSync(dirname(mirror), { recursive: true, mode: 0o700 });
    linkSync(saved.sessionFile, mirror);
    assert.equal((await rpc({ type: "switch_session", sessionPath: saved.sessionFile })).cancelled, false);
    await handled("@author private-undelivered");
    assert.match(notices.at(-1)!, /not sent.*\/swarm resume/i);
    prompt("What is a symlink?", "ordinary");
    const passive = await next("lead");
    assert.match(passive.last, /What is a symlink/);
    assert.deepEqual(passive.names.sort(), ["bash", "edit", "read", "write"]);
    await passive.settle("A link to another path.");
    await handled("/swarm resume");
    assert.match(notices.at(-1)!, /reconnected/i);
    const reconnected = await rpc({ type: "get_state" });
    assert.equal(reconnected.sessionId, saved.sessionId);
    assert.equal(reconnected.isStreaming, false);
    await handled("@author private question after reload");
    const restored = await next("author");
    assert.match(restored.history, /private answer after completion/);
    assert.match(restored.last, /private question after reload/);
    await restored.settle("private answer after reload");
    const recording = authorRecording();
    assert.equal(recording.file, original.file);
    assert.ok(recording.history.startsWith(original.history));
    assert.match(recording.history, /private answer after reload/);

    await handled("/swarm summarize again");
    const continued = await next("lead");
    coordinator(continued);
    assert.match(continued.last, /summarize again/);
    continued.reply("", ["read_board", { seqs: [3] }]);
    const summary = await next("lead");
    assert.match(summary.last, /Build green/);
    summary.reply("", ["post_message", { text: "[done] Summary sent" }]);
    const reporting = await next("lead");
    assert.deepEqual(reporting.names, []);
    // This arrives after [done] but before settlement. Pi does not run another
    // before_agent_start when consuming this queue inside the current run.
    assert.equal((await rpc({ type: "follow_up", message: "Who checked syntax?" })).disposition, "queued");
    reporting.reply("Ready.");
    const queued = await next("lead");
    coordinator(queued);
    assert.match(queued.last, /Who checked syntax/);
    (await checkShell(queued)).reply("", ["swarm", { action: "status" }]);
    const roster = await next("lead");
    assert.match(roster.last, /@lint.*killed/);
    roster.reply("", ["post_message", { text: "[done] Ownership confirmed" }]);
    await (await next("lead")).settle("The author and lint helper.");

    // A resumed board must advance its own receipt, not start another journal.
    assert.equal((await rpc({ type: "switch_session", sessionPath: saved.sessionFile })).cancelled, false);
    await handled("/swarm board");
    assert.match(notices.at(-1)!, /\(done\)[\s\S]*Summary sent[\s\S]*Ownership confirmed/);
    await handled("/swarm resume");
    assert.match(notices.at(-1)!, /reconnected/i);
    assert.equal((await rpc({ type: "get_state" })).isStreaming, false);
    await handled("/swarm stop");
    await handled("@author private-undelivered");
    assert.match(notices.at(-1)!, /not sent.*stopped/i);
    prompt("Back to normal", "ordinary");
    const ordinary = await next("lead");
    assert.match(ordinary.last, /Back to normal/);
    assert.deepEqual(ordinary.names.sort(), ["bash", "edit", "read", "write"]);
    await ordinary.settle("OK.");

    // Reopen the stopped journal with the sync mirror still linked. Only a fresh DM may spend quota.
    const before = requestCount;
    assert.equal((await rpc({ type: "switch_session", sessionPath: saved.sessionFile })).cancelled, false);
    await handled("/swarm board");
    assert.match(notices.at(-1)!, /\(stopped\)[\s\S]*Summary sent/);
    await handled("/swarm recover");
    assert.match(notices.at(-1)!, /Swarm recovered/);
    assert.equal((await rpc({ type: "get_state" })).isStreaming, false);
    assert.equal(requestCount, before);
    await handled("@author private question after recovery");
    const recovered = await next("author");
    assert.match(recovered.last, /private question after recovery/);
    assert.match(recovered.history, /private answer after reload/);
    await recovered.settle("private answer after recovery");
    const after = authorRecording();
    assert.equal(after.file, original.file);
    assert.ok(after.history.startsWith(recording.history));
    assert.match(after.history, /private answer after recovery/);

    assert.equal((await rpc({ type: "switch_session", sessionPath: saved.sessionFile })).cancelled, false);
    await handled("/swarm resume");
    assert.match(notices.at(-1)!, /reconnected/i);
    await handled("/swarm board");
    assert.match(notices.at(-1)!, /@author \(worker\) waiting[\s\S]*@lint .*killed[\s\S]*Ownership confirmed[\s\S]*Stopped by the user/);
    assert.equal((await rpc({ type: "get_state" })).isStreaming, false);
    assert.equal(requestCount, before + 1);
    await handled("/swarm stop");
    prompt("/swarm board", "final");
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
          if (event.command === "prompt") assert.equal(event.data.disposition, event.id === "ordinary" ? "started" : "handled");
          if (event.id === "final") {
            assert.match(notices.at(-1)!, /\(stopped\)[\s\S]*Summary sent/);
            return;
          }
          if (event.id === "stop") idle.emit("stopped");
          if (event.id?.startsWith("rpc-")) idle.emit(event.id, event.data);
        }
        if (event.type === "extension_error" || event.isError) assert.fail(line);
        if (event.message?.errorMessage && !(stopping && event.message.stopReason === "aborted")) assert.fail(line);
        if (event.type === "entry_appended") {
          if (event.entry.data?.goal === "Check the build") swarmId = event.entry.data.id;
          assert.doesNotMatch(line, /private (question|answer)|private-undelivered/);
          const members: Member[] = event.entry.data?.members ?? [];
          for (const m of members) if (m.state === "waiting") idle.emit(m.name);
        }
        if (event.type === "agent_settled") {
          assert.equal(event.aborted, stopping);
          idle.emit("lead");
        }
        if (event.type !== "extension_ui_request" || event.method !== "notify") continue;
        assert.equal(event.notifyType ?? "info", event.message.startsWith("Private message") ? "warning" : "info", event.message);
        assert.doesNotMatch(event.message, /private (question|answer)|private-undelivered/);
        notices.push(event.message);
      }
    }
    assert.fail("Pi exited before reporting the completed board");
  }
  await Promise.all([observe(), scenario()]);
});
