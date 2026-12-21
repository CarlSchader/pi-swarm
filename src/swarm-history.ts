import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Channel, Member, Post, State } from "./types.ts";

export const journalTag = "pi-swarm.v1";
const uuid = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i;

type Queues = Map<string, Set<number>>;
// Positive IDs enqueue, negative IDs acknowledge (including out-of-order reads).
// null removes a recipient. An empty delta retains a known snapshot, unlike legacy absence.
type PendingDelta = Record<string, number[] | null>;

function queues(posts: NonNullable<State["pendingPosts"]>): Queues {
  return new Map(Object.entries(posts).map(([name, ids]) => [name, new Set(ids)]));
}

function diff(previous: Queues, next: Queues): PendingDelta {
  const changes = new Map<string, number[] | null>();
  for (const name of previous.keys()) if (!next.has(name)) changes.set(name, null);
  for (const [name, ids] of next) {
    const old = previous.get(name);
    const delta: number[] = [];
    if (old) for (const id of old) if (!ids.has(id)) delta.push(-id);
    for (const id of ids) if (!old?.has(id)) delta.push(id);
    if (!old || delta.length) changes.set(name, delta);
  }
  return Object.fromEntries(changes);
}

function apply(pending: Queues, delta: PendingDelta) {
  if (!delta || typeof delta !== "object" || Array.isArray(delta)) return false;
  for (const [name, changes] of Object.entries(delta)) {
    if (changes === null) {
      pending.delete(name);
      continue;
    }
    if (!Array.isArray(changes)) return false;
    const ids = pending.get(name) ?? new Set<number>();
    for (const id of changes) {
      if (!Number.isSafeInteger(id) || !id) return false;
      if (id > 0) {
        if (ids.has(id)) return false;
        ids.add(id);
      } else if (!ids.delete(-id)) return false;
    }
    pending.set(name, ids);
  }
  return true;
}

function header(state: State) {
  return JSON.stringify([state.title, state.done, state.stopped, !!state.pendingPosts, !!state.channels]);
}

/** Posts are append-only. Capture the live state now, not when Pi flushes the session. */
export function journal(pi: ExtensionAPI, restored?: State) {
  let offset = restored?.posts.length ?? 0;
  let lastHeader = restored && header(restored);
  let wasStopped = restored?.stopped;
  let previous = restored?.pendingPosts && queues(restored.pendingPosts);
  const members = new Map(restored?.members.map(m => [m.name, JSON.stringify(m)]));
  const channels = new Map(restored?.channels?.map(c => [c.name, JSON.stringify(c)]));
  const cursors = new Map(Object.entries(restored?.cursors ?? {}));
  return (state: State, stageRecovery?: (data: unknown) => void) => {
    const { id, goal, title, done, stopped, posts, pendingPosts } = state;
    // Delivery can finish without a new post, cursor movement or a member state change.
    const next = pendingPosts && queues(pendingPosts);
    const pendingDelta = previous && next && diff(previous, next);
    const current = header(state);
    // A raw 'working' frame restores differently when stopped. Pin the actual roster across that boundary.
    const changed = stopped !== wasStopped ? state.members : state.members.filter(m => members.get(m.name) !== JSON.stringify(m));
    const updates = state.channels?.filter(c => channels.get(c.name) !== JSON.stringify(c));
    const moved = Object.entries(state.cursors ?? {}).filter(([name, n]) => cursors.get(name) !== n);
    if (!changed.length && !updates?.length && !moved.length && offset === posts.length && lastHeader === current &&
        (!pendingDelta || !Object.keys(pendingDelta).length)) return false;
    const entry = {
      id, title, done, stopped, cursors: Object.fromEntries(moved), offset, members: changed, channels: updates, posts: posts.slice(offset),
      ...(pendingDelta ? { pendingDelta } : { pendingPosts }),
      ...(lastHeader === undefined ? { goal } : {}),
      ...(stageRecovery ? { recovery: randomUUID() } : {}),
    };
    stageRecovery?.(entry);
    pi.appendEntry(journalTag, structuredClone(entry));
    offset = posts.length;
    lastHeader = current;
    wasStopped = stopped;
    previous = next;
    for (const member of changed) members.set(member.name, JSON.stringify(member));
    for (const channel of updates ?? []) channels.set(channel.name, JSON.stringify(channel));
    for (const [name, n] of moved) cursors.set(name, n);
    return true;
  };
}

function identifier(value: unknown) {
  return typeof value === "string" && /^[a-z0-9][a-z0-9_-]*$/i.test(value);
}

function validChannel(c: Channel) {
  return c && identifier(c.name) && identifier(c.creator) &&
    (c.topic === undefined || typeof c.topic === "string") && (c.archived === undefined || typeof c.archived === "boolean");
}

function validMember(m: Member) {
  return m && identifier(m.name) &&
    ["worker", "verifier", "monitor", "coordinator"].includes(m.role) &&
    ["working", "waiting", "paused", "killed"].includes(m.state) &&
    typeof m.model === "string" && typeof m.brief === "string" &&
    [m.owner, m.group, m.forkFrom].every(v => v === undefined || identifier(v)) &&
    (m.workspace === undefined || ["inherit", "share", "branch"].includes(m.workspace)) &&
    (m.channels === undefined || (Array.isArray(m.channels) && m.channels.every(identifier))) &&
    (m.wait === undefined || (m.wait && typeof m.wait === "object" && !Array.isArray(m.wait) &&
      (m.wait.since === undefined || (Number.isSafeInteger(m.wait.since) && m.wait.since >= 0)) &&
      (m.wait.mentions_only === undefined || typeof m.wait.mentions_only === "boolean"))) &&
    [m.progress, m.error].every(v => v === undefined || typeof v === "string") &&
    [m.readOnly, m.isolated].every(v => v === undefined || typeof v === "boolean");
}

function validPost(p: Post, id: number) {
  return p && p.id === id && Number.isFinite(p.time) && Number.isFinite(new Date(p.time).getTime()) && identifier(p.from) &&
    (p.channel === undefined || identifier(p.channel)) && typeof p.text === "string" && Array.isArray(p.to) && p.to.every(identifier);
}

/** Rebuild only the last board on this path. Imported sessions are data, not authority to run agents. */
export function restoreBoard(ctx: ExtensionContext): State | undefined {
  let state: State | undefined;
  let pending: Queues | undefined;
  const members = new Map<string, Member>();
  const channels = new Map<string, Channel>();
  for (const entry of ctx.sessionManager.getBranch()) {
    if (entry.type !== "custom" || entry.customType !== journalTag) continue;
    const data = entry.data as Omit<State, "goal"> & { offset: number; goal?: string; pendingDelta?: PendingDelta };
    if (typeof data?.goal === "string") {
      state = { id: data.id, title: "", goal: data.goal, done: false, members: [], posts: [] };
      members.clear();
      channels.clear();
      pending = undefined;
    }
    if (!state || !data || typeof data.id !== "string" || !uuid.test(data.id) || data.id !== state.id ||
        typeof data.done !== "boolean" || typeof data.title !== "string" ||
        (data.stopped !== undefined && typeof data.stopped !== "boolean") ||
        (data.channels !== undefined && (!Array.isArray(data.channels) || !data.channels.every(validChannel))) ||
        data.offset !== state.posts.length || !Array.isArray(data.posts) || !Array.isArray(data.members) ||
        !data.members.every(validMember) || !data.posts.every((p, i) => validPost(p, data.offset + i + 1))) {
      state = undefined;
      continue;
    }
    state.title = data.title;
    state.done = data.done;
    if (data.stopped !== undefined) state.stopped = data.stopped;
    if (data.channels) {
      state.channels ??= [];
      for (const c of data.channels) channels.set(c.name, { ...c });
    }
    for (const m of data.members) members.set(m.name, structuredClone(m));
    for (const p of data.posts) state.posts.push({ ...p, to: [...p.to] });
    // Existing v1 histories have full snapshots or no delivery data. Never infer mail from cursors.
    if (data.pendingDelta !== undefined) {
      if (!pending || data.pendingPosts !== undefined || !apply(pending, data.pendingDelta)) {
        state = undefined;
        continue;
      }
    } else {
      const snapshot = data.pendingPosts;
      if (snapshot !== undefined && (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot) ||
          !Object.values(snapshot).every(ids => Array.isArray(ids) && new Set(ids).size === ids.length))) {
        state = undefined;
        continue;
      }
      pending = snapshot && queues(snapshot);
    }
    if (data.cursors !== undefined) {
      if (!data.cursors || typeof data.cursors !== "object" || Array.isArray(data.cursors)) {
        state = undefined;
        continue;
      }
      state.cursors ??= {};
      for (const [key, n] of Object.entries(data.cursors)) {
        if (!members.has(key) || !Number.isSafeInteger(n) || n < 0 || n > state.posts.length) {
          state = undefined;
          break;
        }
        state.cursors[key] = n;
      }
    }
  }
  if (!state || members.get("coordinator")?.role !== "coordinator") return;
  if (pending) {
    const { posts } = state;
    state.pendingPosts = Object.fromEntries(Array.from(pending, ([name, ids]) => [name, [...ids]]));
    for (const [name, ids] of Object.entries(state.pendingPosts)) {
      const recipient = members.get(name);
      if (!recipient || recipient.state === "killed" || recipient.role === "monitor" ||
          !ids.every((id, i) => Number.isSafeInteger(id) && id > (ids[i - 1] ?? 0) && posts[id - 1]?.to.includes(name))) return;
    }
  }
  if (state.channels) state.channels = [...channels.values()];
  state.members = [...members.values()];
  for (const m of state.members) {
    if (m.state !== "working") continue;
    // Soft completion can leave a worker's assignment in flight.
    m.state = !state.stopped && (m.role === "worker" || m.role === "verifier") ? "paused" : "waiting";
    if (m.state === "paused") m.error = "Interrupted; mention this member to resume.";
  }
  return state;
}
