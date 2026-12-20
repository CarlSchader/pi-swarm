import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Member, Post, State } from "./types.ts";

const tag = "pi-swarm.v1";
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

/** Posts are append-only. Capture the live state now, not when Pi flushes the session. */
export function journal(pi: ExtensionAPI) {
  let offset = 0;
  let lastHeader: string | undefined;
  let previous: Queues | undefined;
  const members = new Map<string, string>();
  const cursors = new Map<string, number>();
  return (state: State) => {
    const { id, goal, title, done, posts, pendingPosts } = state;
    // Delivery can finish without a new post, cursor movement or a member state change.
    const next = pendingPosts && queues(pendingPosts);
    const pendingDelta = previous && next && diff(previous, next);
    const header = JSON.stringify([title, done, !!next]);
    const changed = state.members.filter(m => members.get(m.name) !== JSON.stringify(m));
    const moved = Object.entries(state.cursors ?? {}).filter(([name, n]) => cursors.get(name) !== n);
    if (!changed.length && !moved.length && offset === posts.length && lastHeader === header &&
        (!pendingDelta || !Object.keys(pendingDelta).length)) return;
    const entry = {
      id, title, done, cursors: Object.fromEntries(moved), offset, members: changed, posts: posts.slice(offset),
      ...(pendingDelta ? { pendingDelta } : { pendingPosts }),
      ...(lastHeader === undefined ? { goal } : {}),
    };
    pi.appendEntry(tag, structuredClone(entry));
    offset = posts.length;
    lastHeader = header;
    previous = next;
    for (const member of changed) members.set(member.name, JSON.stringify(member));
    for (const [name, n] of moved) cursors.set(name, n);
  };
}

function validMember(m: Member) {
  return m && typeof m.name === "string" && /^[a-z0-9][a-z0-9_-]*$/i.test(m.name) &&
    ["worker", "verifier", "monitor", "coordinator"].includes(m.role) &&
    ["working", "waiting", "paused", "killed"].includes(m.state) &&
    typeof m.model === "string" && typeof m.brief === "string" &&
    [m.group, m.forkFrom, m.progress, m.error].every(v => v === undefined || typeof v === "string") &&
    [m.readOnly, m.isolated].every(v => v === undefined || typeof v === "boolean");
}

function validPost(p: Post, id: number) {
  return p && p.id === id && Number.isFinite(p.time) && typeof p.from === "string" &&
    typeof p.text === "string" && Array.isArray(p.to) && p.to.every(v => typeof v === "string");
}

/** Rebuild only the last board on this path. Imported sessions are data, not authority to run agents. */
export function restoreBoard(ctx: ExtensionContext): State | undefined {
  let state: State | undefined;
  let pending: Queues | undefined;
  const members = new Map<string, Member>();
  for (const entry of ctx.sessionManager.getBranch()) {
    if (entry.type !== "custom" || entry.customType !== tag) continue;
    const data = entry.data as Omit<State, "goal"> & { offset: number; goal?: string; pendingDelta?: PendingDelta };
    if (typeof data?.goal === "string") {
      state = { id: data.id, title: "", goal: data.goal, done: false, members: [], posts: [] };
      members.clear();
      pending = undefined;
    }
    if (!state || !data || typeof data.id !== "string" || !uuid.test(data.id) || data.id !== state.id ||
        typeof data.done !== "boolean" || typeof data.title !== "string" ||
        data.offset !== state.posts.length || !Array.isArray(data.posts) || !Array.isArray(data.members) ||
        !data.members.every(validMember) || !data.posts.every((p, i) => validPost(p, data.offset + i + 1))) {
      state = undefined;
      continue;
    }
    state.title = data.title;
    state.done = data.done;
    for (const m of data.members) members.set(m.name, { ...m });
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
    if (data.cursors && typeof data.cursors === "object") {
      state.cursors ??= {};
      for (const [key, n] of Object.entries(data.cursors)) {
        if (members.has(key) && Number.isSafeInteger(n) && n >= 0 && n <= state.posts.length) state.cursors[key] = n;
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
  state.members = [...members.values()];
  for (const m of state.members) {
    if (m.state === "working") m.state = state.done ? "waiting" : "paused";
  }
  return state;
}
