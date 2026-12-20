import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, type Stats } from "node:fs";
import { copyFile, lstat, mkdir, readFile, readdir, readlink, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { devNull } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type { Workspace } from "./types.ts";

type Mode = Exclude<Workspace, "inherit">;

const execute = promisify(execFile);
const maxEntries = 100_000;
const maxBytes = 4 * 1024 ** 3;

// A coordinator started from a Git hook may have repository-specific environment
// overrides. Do not redirect either setup or the worker's Git writes back to it.
export function workspaceEnv() {
  const env = { ...process.env };
  for (const key of ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_PREFIX", "GIT_NAMESPACE"]) delete env[key];
  return env;
}

async function git(cwd: string, args: string[], signal?: AbortSignal) {
  const { stdout } = await execute("git", ["-c", `core.hooksPath=${devNull}`, "-c", "core.fsmonitor=false", ...args], {
    cwd, signal, maxBuffer: 32 * 1024 ** 2,
    env: { ...workspaceEnv(), GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", GIT_ALLOW_PROTOCOL: "file", GIT_NO_LAZY_FETCH: "1" },
  });
  return stdout;
}

async function head(repo: string, signal?: AbortSignal) {
  try {
    return (await git(repo, ["rev-parse", "--verify", "--quiet", "HEAD"], signal)).trim();
  } catch (error) {
    if ((error as { code?: number }).code === 1) return; // unborn branch
    throw error;
  }
}

async function exists(path: string) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
}

function inside(root: string, path: string) {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
}

async function repository(cwd: string) {
  for (let dir = cwd; ; dir = dirname(dir)) {
    if (await exists(join(dir, ".git"))) return dir;
    if (dirname(dir) === dir) return undefined;
  }
}

// Copy exactly the files on disk, not the blobs at HEAD. Never follow a link
// while copying, including a tracked directory replaced with a symlink.
async function copyTracked(root: string, dest: string, signal: AbortSignal) {
  const paths = await git(root, ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], signal);
  for (const file of new Set(paths.split("\0"))) {
    signal.throwIfAborted();
    if (!file) continue;
    const from = resolve(root, file);
    const to = resolve(dest, file);
    if (!inside(root, from) || !inside(dest, to) || file.split("/").includes(".git") || file.includes("\uFFFD")) {
      throw new Error(`Unsafe or non-UTF8 path: ${file}`);
    }
    if (!(await exists(from))) continue; // unstaged deletion
    if (await realpath(dirname(from)) !== dirname(from)) throw new Error(`Symlinked parent: ${file}`);
    const stat = await lstat(from);
    if (stat.isDirectory()) {
      if (await exists(join(from, ".git"))) throw new Error(`Cannot isolate nested Git checkout: ${file}`);
      continue; // a file replaced by a directory; its untracked children are listed separately
    }
    await mkdir(dirname(to), { recursive: true });
    if (await realpath(dirname(to)) !== dirname(to)) throw new Error(`Unsafe destination: ${file}`);
    await copyEntry(root, from, to, stat);
  }
}

async function copyEntry(root: string, from: string, to: string, stat: Stats) {
  if (stat.isFile()) return copyFile(from, to);
  if (!stat.isSymbolicLink()) throw new Error(`Cannot copy special file: ${from}`);
  const target = await readlink(from);
  // A .. after a link component can escape even if lexical normalization stays inside.
  const parts = target.split(sep).filter(part => part && part !== ".");
  while (parts[0] === "..") parts.shift();
  if (parts.includes("..") || isAbsolute(target) || !inside(root, resolve(dirname(from), target))) {
    throw new Error(`Link leaves workspace: ${from}`);
  }
  await symlink(target, to);
}

// Non-Git folders have no index to tell us if discarding a copy is safe.
// Record a content fingerprint including modes, empty directories and links.
async function snapshot(root: string, dest?: string, signal?: AbortSignal) {
  const hash = createHash("sha256");
  let count = 0;
  let bytes = 0;
  async function visit(dir: string) {
    for (const name of (await readdir(join(root, dir))).sort()) {
      signal?.throwIfAborted();
      const path = join(dir, name);
      if (name === ".git") throw new Error(`Cannot isolate nested Git checkout: ${path}`);
      const from = join(root, path);
      const stat = await lstat(from);
      if (++count > maxEntries || (bytes += stat.size) > maxBytes) throw new Error("Folder exceeds 100,000 entries or 4 GiB");
      hash.update(JSON.stringify([path, stat.mode, stat.isDirectory() ? 0 : stat.size]));
      if (stat.isDirectory()) {
        if (dest) await mkdir(join(dest, path), { mode: stat.mode });
        await visit(path);
      } else {
        if (dest) await copyEntry(root, from, join(dest, path), stat);
        if (stat.isSymbolicLink()) hash.update(await readlink(from));
        else if (stat.isFile()) for await (const chunk of createReadStream(from, { signal })) hash.update(chunk);
        else throw new Error(`Cannot snapshot special file: ${from}`);
      }
    }
  }
  await visit("");
  return hash.digest("hex");
}

async function layout(cwd: string, dir: string) {
  const source = await realpath(cwd);
  const repo = await repository(source);
  if (await realpath(dir) !== dir) throw new Error("Unsafe workspace storage path");
  const dest = join(dir, "workspace");
  if (inside(repo ?? source, dest) || inside(dest, source)) throw new Error("Swarm storage must be outside the source workspace");
  const work = join(dest, relative(repo ?? source, source));
  return { source, repo, dest, work, marker: join(dir, "workspace.json") };
}

// A local clone copies the dangling index tree as well as committed history.
// Skip checkout (it could introduce links before copyTracked), remove the
// push target, and avoid sharing writable objects with the source repository.
async function clone(repo: string, dest: string, base: string | undefined, signal: AbortSignal) {
  await git(repo, ["clone", "--local", "--no-hardlinks", "--no-checkout", "--origin", "origin", "--", repo, dest], signal);
  await verifyClone(dest, signal);
  await git(dest, ["remote", "remove", "origin"], signal);
  await git(dest, ["symbolic-ref", "HEAD", `refs/heads/swarm-${randomUUID()}`], signal);
  if (base) await git(dest, ["update-ref", "HEAD", base], signal);
}

async function verifyClone(dest: string, signal?: AbortSignal) {
  const admin = join(dest, ".git");
  const objects = join(admin, "objects");
  if (!(await lstat(admin)).isDirectory() || await exists(join(admin, "commondir")) ||
      await realpath(objects) !== objects || await exists(join(objects, "info/alternates"))) {
    throw new Error("Independent clone cannot use linked Git metadata or alternate object stores");
  }
  if (await git(dest, ["rev-parse", "--show-toplevel"], signal) !== `${dest}\n`) {
    throw new Error("Independent clone points to a different checkout");
  }
}

async function verify(paths: Awaited<ReturnType<typeof layout>>, mode?: Mode, signal?: AbortSignal) {
  const { source, repo, dest, work, marker } = paths;
  if (!(await lstat(marker)).isFile() || await realpath(dest) !== dest || await realpath(work) !== work) {
    throw new Error("Unsafe workspace path");
  }
  const saved = JSON.parse(await readFile(marker, "utf8"));
  if (saved.source !== source || saved.repo !== repo) throw new Error("Workspace belongs to a different project");
  const stored = saved.mode ?? "share"; // existing linked worktrees predate workspace modes
  if ((stored !== "share" && stored !== "branch") || (mode && mode !== stored)) throw new Error("Workspace mode changed");
  if (stored === "branch") await verifyClone(dest, signal);
  else if (repo) {
    const pointer = join(dest, ".git");
    if (!(await lstat(pointer)).isFile() || await readFile(pointer, "utf8") !== saved.gitfile) {
      throw new Error("Worktree registration changed");
    }
  }
  return { mode: stored, fingerprint: saved.fingerprint as string | undefined };
}

/** Re-open an existing member's copy on subsequent wakes and after a reload. */
export async function isolate(cwd: string, dir: string, signal: AbortSignal, mode: Mode = "share"): Promise<string> {
  const paths = await layout(cwd, dir);
  const { source, repo, dest, work, marker } = paths;
  signal.throwIfAborted();
  if (mode !== "share" && mode !== "branch") throw new Error("Invalid workspace mode");
  if (mode === "branch" && !repo) throw new Error("Branch workspaces require a Git repository");
  if (await exists(marker)) {
    await verify(paths, mode, signal);
    return work;
  }
  await mkdir(dest, { mode: 0o700 }); // never adopt or overwrite an existing directory
  let fingerprint: string | undefined;
  let gitfile: string | undefined;
  try {
    if (repo) {
      const index = (await git(repo, ["write-tree"], signal)).trim();
      const base = await head(repo, signal);
      if (mode === "branch") await clone(repo, dest, base, signal);
      else {
        const target = base ? ["--detach", "--no-checkout", dest, base] : ["--orphan", "-b", `swarm-${randomUUID()}`, dest];
        await git(repo, ["worktree", "add", ...target], signal);
        gitfile = await readFile(join(dest, ".git"), "utf8");
      }
      await git(dest, ["read-tree", index], signal);
      await copyTracked(repo, dest, signal);
      await mkdir(work, { recursive: true });
    } else {
      fingerprint = await snapshot(source, dest, signal);
    }
    signal.throwIfAborted();
    await writeFile(marker, JSON.stringify({ source, repo, mode, fingerprint, gitfile }), { mode: 0o600, flag: "wx" });
    return work;
  } catch (error) {
    // No worker has had access to this newly-created copy yet.
    if (repo && mode === "share" && await exists(join(dest, ".git"))) await git(repo, ["worktree", "remove", "--force", dest]);
    else await rm(dest, { recursive: true, force: true });
    throw error;
  }
}

/** Fail closed: a dirty, unmerged, or unverifiable copy needs human attention. */
export async function discard(cwd: string, dir: string): Promise<void> {
  if (!(await exists(join(dir, "workspace")))) return;
  const paths = await layout(cwd, dir);
  const { repo, dest, marker } = paths;
  const { mode, fingerprint } = await verify(paths);
  if (mode === "branch") {
    // Even a clean, landed HEAD says nothing about other branches, stashes,
    // or reflogs held only in this clone. Leave its removal to the user.
    throw new Error("Independent clone may contain local history; review and remove manually");
  }
  if (repo) {
    const tip = await head(dest);
    if (tip) await git(repo, ["merge-base", "--is-ancestor", tip, "HEAD"]);
    // Both status and worktree remove trust skip-worktree/assume-unchanged
    // flags. Check before status can refresh the index or set more flags.
    const ignoreStat = await git(dest, ["config", "--bool", "--default", "false", "core.ignoreStat"]);
    const entries = await git(dest, ["ls-files", "--cached", "-v", "-z"]);
    if (ignoreStat.trim() !== "false" || entries.split("\0").some(entry => entry && !entry.startsWith("H "))) {
      throw new Error("Git index flags or core.ignoreStat may hide changes");
    }
    if (await git(dest, ["status", "--porcelain", "--ignored", "--untracked-files=all"])) throw new Error("Uncommitted files");
    await git(repo, ["worktree", "remove", dest]);
  } else {
    if (await snapshot(dest) !== fingerprint) throw new Error("Modified working copy");
    await rm(dest, { recursive: true });
  }
  await rm(marker);
}
