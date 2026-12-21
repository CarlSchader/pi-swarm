import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync, type BigIntStats } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { getAgentDir, type CustomEntry, type ExtensionContext, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { journalTag, restoreBoard } from "./swarm-history.ts";
import type { State } from "./types.ts";

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
type Frame = CustomEntry<{ id: string; goal?: string }>;
const isFrame = (entry: SessionEntry): entry is Frame => entry.type === "custom" && entry.customType === journalTag;

// Cache only the running hash, never authority to reconnect. A successful explicit
// verification reseeds it even after a reload or a copy of the live State object.
interface Head { swarm: string; entry: string; digest: string; origin?: string }
const heads = new WeakMap<ExtensionContext["sessionManager"], Head>();

function advance(previous: Head | undefined, frame: Frame): Head {
  if (!frame.id || !frame.data || (previous ? previous.swarm !== frame.data.id : typeof frame.data.goal !== "string")) {
    throw new Error("Incomplete swarm journal.");
  }
  const digest = hash([previous?.digest, frame.id, frame.parentId, frame.data]);
  return { swarm: frame.data.id, entry: frame.id, digest, origin: previous?.origin };
}

// agent-session-sync stages <agent>/sessions/**/*.jsonl by hard link. Account
// for both names, never just the link count. Staging can change between saves
// without changing the original file's identity or granting the mirror resume.
function hasSyncMirror(file: string, session: BigIntStats) {
  if (session.nlink !== 2n || !process.getuid || session.uid !== BigInt(process.getuid())) return false;
  const sessions = resolve(getAgentDir(), "sessions") + sep;
  const original = resolve(file);
  if (!original.startsWith(sessions) || !original.endsWith(".jsonl") || realpathSync(file) !== original) return false;

  const stateHome = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  if (!isAbsolute(stateHome)) return false;
  const stage = resolve(stateHome, "agent-session-sync", "stage", "pi");
  const root = lstatSync(stage, { bigint: true, throwIfNoEntry: false });
  if (!root?.isDirectory() || root.uid !== session.uid || (root.mode & 0o077n) !== 0n) return false;

  const path = join(stage, original.slice(sessions.length));
  const mirror = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return mirror?.isFile() && mirror.nlink === 2n && mirror.dev === session.dev && mirror.ino === session.ino &&
    realpathSync(path) === path;
}

/** Only coordinator sessions are backed up. Receipts and worker recordings must remain single-link. */
export function coordinatorSessionStat(file: string) {
  const session = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!session) return;
  if (!session.isFile()) throw new Error("Expected a regular Pi session file, not a symlink or directory.");
  if (session.nlink !== 1n && !hasSyncMirror(file, session)) {
    throw new Error("Unexpected hard link on Pi session file. Only a verified agent-session-sync mirror is allowed.");
  }
  return session;
}

function origin(ctx: ExtensionContext, file: string) {
  // Pi buffers setup/custom entries until the first user or assistant message.
  const session = coordinatorSessionStat(file);
  if (!session) return;
  const project = lstatSync(ctx.cwd, { bigint: true });
  const id = ctx.sessionManager.getSessionId();
  if (!id) throw new Error("Missing Pi session ID.");
  if (!project.isDirectory()) throw new Error("Expected the original project directory, not a symlink.");
  return hash([id, ctx.sessionManager.getHeader?.(),
    resolve(file), realpathSync(file), String(session.dev), String(session.ino), String(session.birthtimeNs),
    resolve(ctx.cwd), realpathSync(ctx.cwd), String(project.dev), String(project.ino)]);
}

// One private receipt per Pi file, not per board: starting another swarm must
// also supersede every older snapshot accessible through /tree. No transcript
// content, paths, or user-supplied IDs are written into the receipt or its name.
function receipt(file: string, create: boolean) {
  const agent = resolve(getAgentDir());
  const dir = join(agent, "swarm");
  for (const path of [agent, dir]) {
    if (create) mkdirSync(path, { recursive: true, mode: 0o700 });
    if (!lstatSync(path).isDirectory()) throw new Error("Unsafe swarm storage directory.");
  }
  const path = join(dir, `resume-${hash(realpathSync(file))}`);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1 || stat.size > 128)) throw new Error("Unsafe swarm receipt.");
  return path;
}

function writeReceipt(path: string, proof: string) {
  const temp = `${path}.${randomUUID()}`;
  writeFileSync(temp, proof, { flag: "wx", mode: 0o600 });
  try { renameSync(temp, path); }
  catch (error) { unlinkSync(temp); throw error; }
}

/** Called synchronously after a successful journal append, never on passive restore. */
export function remember(ctx: ExtensionContext, state: State): boolean {
  const manager = ctx.sessionManager;
  const file = manager.getSessionFile?.();
  if (!file || !ctx.isProjectTrusted?.()) return false;
  const frame = manager.getLeafEntry?.() ?? manager.getBranch().at(-1);
  const previous = heads.get(manager);
  if (!frame || !isFrame(frame) || frame.id === previous?.entry) return false;
  if (frame.data?.id !== state.id) throw new Error("Wrong swarm journal; resume disabled.");
  const head = advance(frame.data.goal === undefined ? previous : undefined, frame);
  heads.set(manager, head);
  const current = origin(ctx, file);
  if (!current) return false;
  if (head.origin && head.origin !== current) throw new Error("Swarm session or project replaced; resume disabled.");
  head.origin = current;
  writeReceipt(receipt(file, true), hash([current, head.digest]));
  return true;
}

export type Reconnect = "resume" | "recover";

// Pi assigns the new entry ID during append. Until then, bind the verified stopped head
// to one exact parent + recovery delta. The same atomic file covers either side of a crash.
function intent(current: string, stopped: Head, change: string) {
  return change + hash([current, stopped.digest, change]);
}

/** Check the actual current branch again at opt-in, not just the cached UI state. */
export function verifyResume(ctx: ExtensionContext, state: State, action: Reconnect = "resume") {
  if (action === "resume" && state.stopped) throw new Error("This swarm was stopped. Use /swarm recover in the original saved session.");
  if (action === "recover" && state.stopped !== true) throw new Error("This swarm was not stopped. Use /swarm resume instead.");
  if (!ctx.isProjectTrusted?.()) throw new Error("Reconnecting requires the original trusted project. Check /trust.");
  const manager = ctx.sessionManager;
  const file = manager.getSessionFile?.();
  if (!file) throw new Error("Reconnecting requires a saved Pi session, not --no-session.");
  let finalize: (() => void) | undefined;
  try {
    const current = origin(ctx, file);
    if (!current) throw new Error("Missing session file.");
    const branch = manager.getBranch();
    const entries = manager.getEntries?.() ?? branch;
    const last = entries.findLastIndex(isFrame);
    // Ordinary Pi messages may follow the checkpoint, but not a rewind or split.
    const tail = entries.slice(last);
    if (last < 0 || tail.some((e, i) => e.id !== branch.at(i - tail.length)?.id)) throw new Error("Branch changed.");
    let head: Head | undefined, previous: Head | undefined;
    for (const frame of branch) {
      if (!isFrame(frame) || frame.data?.id !== state.id) continue;
      previous = head;
      head = advance(head, frame);
    }
    if (!head || !isDeepStrictEqual(restoreBoard(ctx), state)) throw new Error("Snapshot changed.");
    const path = receipt(file, false);
    const proof = readFileSync(path, "utf8");
    const normal = hash([current, head.digest]);
    const staged = state.stopped && proof.length === 128 && proof === intent(current, head, proof.slice(0, 64));
    if (proof !== normal && !staged) {
      // Only the staged reversal can finish a partial commit. Include Pi's actual ID in the normal receipt.
      const frame = entries[last];
      if (!previous || state.stopped !== false || !isFrame(frame) || frame.id !== head.entry ||
          frame.parentId !== entries[last - 1]?.id || proof !== intent(current, previous, hash([frame.parentId, frame.data]))) {
        throw new Error("Receipt mismatch.");
      }
      finalize = () => writeReceipt(path, normal);
    }
    const verified = { ...head, origin: current };
    heads.set(manager, verified);
    if (action === "recover") {
      const parent = branch.at(-1)!.id;
      return (data: unknown) => {
        if (!ctx.isProjectTrusted() || manager.getSessionFile() !== file || manager.getLeafId() !== parent || origin(ctx, file) !== current ||
            readFileSync(receipt(file, false), "utf8") !== proof) throw new Error("Swarm changed before recovery.");
        writeReceipt(path, intent(current, verified, hash([parent, data])));
      };
    }
  } catch (cause) {
    throw new Error("Cannot verify this swarm. Open the latest branch of the original saved Pi session in its original project, or use /swarm <task>.", { cause });
  }
  // Surface write failures as storage errors, not invalid proof. The staged file remains retryable.
  finalize?.();
}
