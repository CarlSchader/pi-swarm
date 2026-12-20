import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, truncateSync, writeFileSync,
} from "node:fs";
import { devNull, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { capturePolicy } from "../src/workers.ts";
import { discard, isolate } from "../src/workspace.ts";

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", ["-c", `core.hooksPath=${devNull}`, "-c", "commit.gpgSign=false",
    "-c", "user.name=Offline", "-c", "user.email=test@example.org", ...args], { cwd, encoding: "utf8" });
}

function project(t: TestContext, init = true) {
  const root = mkdtempSync(join(tmpdir(), "swarm-workspace-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, "project ; odd name");
  const dir = join(root, "storage");
  mkdirSync(join(source, "sub"), { recursive: true });
  mkdirSync(dir);
  writeFileSync(join(source, "sub/file"), "base\n");
  if (init) {
    git(source, "init", "-q");
    writeFileSync(join(source, "deleted"), "old\n");
    writeFileSync(join(source, ".gitignore"), "ignored\n");
    git(source, "add", ".");
    git(source, "commit", "-qm", "base");
  }
  return { source, dir, signal: new AbortController().signal };
}

test("Git isolation includes staged, unstaged, deleted, untracked and symlink entries from the whole checkout", async t => {
  const { source, dir, signal } = project(t);
  writeFileSync(join(source, "sub/file"), "staged\n");
  git(source, "add", "sub/file");
  writeFileSync(join(source, "sub/file"), "unstaged\n");
  rmSync(join(source, "deleted"));
  writeFileSync(join(source, "-a new\nfile"), "new");
  writeFileSync(join(source, "ignored"), "not copied");
  symlinkSync("sub/file", join(source, "link"));
  const status = git(source, "status", "--porcelain");
  const cwd = join(source, "sub");
  const work = await isolate(cwd, dir, signal);
  const root = dirname(work);
  assert.equal(git(root, "status", "--porcelain"), status);
  assert.equal(git(root, "show", ":sub/file"), "staged\n");
  assert.equal(readFileSync(join(work, "file"), "utf8"), "unstaged\n");
  assert.equal(readFileSync(join(root, "-a new\nfile"), "utf8"), "new");
  assert.equal(existsSync(join(root, "deleted")), false);
  assert.equal(existsSync(join(root, "ignored")), false);
  assert.equal(readlinkSync(join(root, "link")), "sub/file");
  writeFileSync(join(root, "link"), "independent");
  assert.equal(await isolate(cwd, dir, signal), work);
  assert.equal(readFileSync(join(source, "sub/file"), "utf8"), "unstaged\n");
  assert.equal(git(source, "status", "--porcelain"), status);
  await assert.rejects(discard(cwd, dir), /Uncommitted/);
  assert.equal(readFileSync(join(work, "file"), "utf8"), "independent");
});

test("an existing extensions directory cannot disguise an ignored permission hook", async t => {
  const { source, dir, signal } = project(t);
  mkdirSync(join(source, ".pi/extensions"), { recursive: true });
  writeFileSync(join(source, ".gitignore"), "gate.ts\n");
  writeFileSync(join(source, ".pi/extensions/readme.txt"), "tracked");
  git(source, "add", ".pi/extensions/readme.txt");
  writeFileSync(join(source, ".pi/extensions/gate.ts"), "export default () => {}");
  const ctx = { cwd: source, isProjectTrusted: () => true } as ExtensionContext;
  const policy = capturePolicy(ctx);
  const work = await isolate(source, dir, signal);
  assert.equal(existsSync(join(work, ".pi/extensions/readme.txt")), true);
  assert.throws(() => policy(ctx, work), /resources differ/);
});

test("new Git repositories retain their first staged changes without needing a commit", async t => {
  const { source, dir, signal } = project(t, false);
  git(source, "init", "-q");
  git(source, "add", "sub/file");
  writeFileSync(join(source, "sub/file"), "work in progress");
  const work = await isolate(source, dir, signal);
  assert.equal(git(work, "show", ":sub/file"), "base\n");
  assert.equal(readFileSync(join(work, "sub/file"), "utf8"), "work in progress");
});

test("removal preserves ignored files and detached commits until they are landed", async t => {
  const { source, dir, signal } = project(t);
  const work = await isolate(source, dir, signal);
  writeFileSync(join(work, "ignored"), "private");
  await assert.rejects(discard(source, dir), /Uncommitted/);
  rmSync(join(work, "ignored"));
  writeFileSync(join(work, "sub/file"), "unlanded\n");
  git(work, "commit", "-qam", "work");
  await assert.rejects(discard(source, dir));
  const head = git(work, "rev-parse", "HEAD").trim();
  git(source, "merge", "--ff-only", head);
  await discard(source, dir);
  assert.equal(existsSync(work), false);
  assert.equal(readFileSync(join(source, "sub/file"), "utf8"), "unlanded\n");
});

for (const flag of ["--skip-worktree", "--assume-unchanged", "core.ignoreStat"]) {
  test(`removal cannot discard edits hidden by ${flag}`, async t => {
    const { source, dir, signal } = project(t);
    const work = await isolate(source, dir, signal);
    if (flag === "core.ignoreStat") git(work, "config", flag, "true");
    else git(work, "update-index", flag, "sub/file");
    writeFileSync(join(work, "sub/file"), "only copy");
    await assert.rejects(discard(source, dir), /may hide changes/);
    assert.equal(readFileSync(join(work, "sub/file"), "utf8"), "only copy");
  });
}

test("plain copies do not follow escaping links or silently delete changed content", async t => {
  const { source, dir, signal } = project(t, false);
  symlinkSync("../../storage", join(source, "sub/link"));
  await assert.rejects(isolate(source, dir, signal), /leaves workspace/);
  rmSync(join(source, "sub/link"));
  symlinkSync("file", join(source, "sub/link"));
  const clean = await isolate(source, dir, signal);
  assert.equal(readlinkSync(join(clean, "sub/link")), "file");
  await discard(source, dir);
  assert.equal(existsSync(clean), false);
  const work = await isolate(source, dir, signal);
  writeFileSync(join(work, "sub/file"), "edit\n");
  await assert.rejects(discard(source, dir), /Modified/);
  assert.equal(readFileSync(join(source, "sub/file"), "utf8"), "base\n");
  assert.equal(readFileSync(join(work, "sub/file"), "utf8"), "edit\n");
});

test("reject oversized copies, aborted setup, changed projects and symlink substitution", async t => {
  const { source, dir, signal } = project(t, false);
  await assert.rejects(isolate(source, dir, AbortSignal.abort()), /aborted/i);
  truncateSync(join(source, "sub/file"), 4 * 1024 ** 3 + 1);
  await assert.rejects(isolate(source, dir, signal), /4 GiB/);
  truncateSync(join(source, "sub/file"), 0);
  const work = await isolate(source, dir, signal);
  await assert.rejects(isolate(join(source, "sub"), dir, signal), /different project/);
  rmSync(work, { recursive: true });
  symlinkSync(source, work);
  await assert.rejects(isolate(source, dir, signal), /Unsafe/);
  await assert.rejects(discard(source, dir), /Unsafe/);
  assert.equal(existsSync(join(source, "sub/file")), true);
});
