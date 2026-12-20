import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

const root = dirname(import.meta.dirname);
const pi = join(root, "node_modules/.bin/pi");

test("RPC cancels startup and pending wakes, preserves user steering and delivers a fresh report once", { timeout: 15_000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), "swarm-rpc-"));
  const child = spawn(pi, ["--mode", "rpc", "--model", "faux/local", "--no-approve", "--no-extensions", "-e", root,
    "-e", join(import.meta.dirname, "fixtures/coordinator-rpc.ts")], {
    cwd: home, stdio: ["pipe", "pipe", "inherit"], signal: t.signal,
    env: { HOME: home, TMPDIR: home, PATH: dirname(process.execPath),
      PI_CODING_AGENT_DIR: home, PI_SWARM_PI: pi, PI_OFFLINE: "1" },
  });
  const closed = once(child, "close");
  t.after(async () => {
    child.stdin.end();
    try { await closed; } finally { rmSync(home, { force: true, recursive: true }); }
  });
  const prompt = (message: string) => JSON.stringify({ type: "prompt", message }) + "\n";
  child.stdin.write(prompt("/swarm cancelled") + prompt("/swarm stop"));
  let settled = 0;
  const deliveries: number[] = [];
  let next: { stale: boolean; user: boolean; tools: string[] } | undefined;
  let buffer = "";
  for await (const chunk of child.stdout.setEncoding("utf8").iterator({ destroyOnReturn: false })) {
    const lines = (buffer + chunk).split("\n");
    buffer = lines.pop()!;
    for (const line of lines) {
      const event = JSON.parse(line);
      if (event.type === "extension_error" || event.success === false) assert.fail(line);
      if (event.type === "entry_appended") {
        const { customType, data } = event.entry;
        assert.notEqual(customType, "unexpected-request");
        if (customType === "next-request") next = data;
        if (customType === "reports-delivered") deliveries.push(data.count);
        if (data?.posts?.some((p: { text: string }) => p.text.includes("pending-worker-report"))) {
          child.stdin.write(settled === 3 ? prompt("/release") : JSON.stringify({ type: "steer", message: "user-steering" }) + "\n");
        }
      }
      if (event.type === "response" && event.command === "steer") child.stdin.write(prompt("/swarm stop"));
      if (event.type !== "agent_settled") continue;
      ++settled;
      assert.equal(event.aborted, settled <= 2);
      if (settled === 3) {
        assert.ok(next?.user, "Pi must retain the user's queued message");
        assert.equal(next.stale, false);
        assert.ok(next.tools.includes("write") && !next.tools.includes("swarm"));
      }
      if (settled === 4) {
        assert.deepEqual(deliveries, [1]);
        return;
      }
      child.stdin.write(prompt(["/swarm busy", "unrelated prompt", "/swarm deliver"][settled - 1]));
    }
  }
  assert.fail("Pi exited before the final delivery");
});
