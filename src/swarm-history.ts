import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Member, Post, State } from "./types.ts";

const tag = "pi-swarm.v1";
const uuid = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i;

/** Posts are append-only. Capture the live state now, not when Pi flushes the session. */
export function journal(pi: ExtensionAPI) {
  let offset = 0;
  let lastHeader: string | undefined;
  const members = new Map<string, string>();
  const cursors = new Map<string, number>();
  return (state: State) => {
    const { id, goal, title, done, posts, pendingPosts } = state;
    // Delivery can finish without a new post, cursor movement or a member state change.
    const header = JSON.stringify([title, done, pendingPosts]);
    const changed = state.members.filter(m => members.get(m.name) !== JSON.stringify(m));
    const moved = Object.entries(state.cursors ?? {}).filter(([name, n]) => cursors.get(name) !== n);
    if (!changed.length && !moved.length && offset === posts.length && lastHeader === header) return;
    const entry = {
      id, title, done, pendingPosts, cursors: Object.fromEntries(moved), offset, members: changed, posts: posts.slice(offset),
      ...(lastHeader === undefined ? { goal } : {}),
    };
    pi.appendEntry(tag, structuredClone(entry));
    offset = posts.length;
    lastHeader = header;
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
  const members = new Map<string, Member>();
  for (const entry of ctx.sessionManager.getBranch()) {
    if (entry.type !== "custom" || entry.customType !== tag) continue;
    const data = entry.data as Omit<State, "goal"> & { offset: number; goal?: string };
    if (typeof data?.goal === "string") {
      state = { id: data.id, title: "", goal: data.goal, done: false, members: [], posts: [] };
      members.clear();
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
    // A missing snapshot is legacy history; {} explicitly means every delivery was acknowledged.
    state.pendingPosts = data.pendingPosts;
    if (data.cursors && typeof data.cursors === "object") {
      state.cursors ??= {};
      for (const [key, n] of Object.entries(data.cursors)) {
        if (members.has(key) && Number.isSafeInteger(n) && n >= 0 && n <= state.posts.length) state.cursors[key] = n;
      }
    }
  }
  if (!state || members.get("coordinator")?.role !== "coordinator") return;
  const pending = state.pendingPosts;
  if (pending !== undefined) {
    if (!pending || typeof pending !== "object" || Array.isArray(pending)) return;
    const { posts } = state;
    for (const [name, ids] of Object.entries(pending)) {
      const recipient = members.get(name);
      if (!recipient || recipient.state === "killed" || recipient.role === "monitor" || !Array.isArray(ids) ||
          !ids.every((id, i) => Number.isSafeInteger(id) && id > (ids[i - 1] ?? 0) && posts[id - 1]?.to.includes(name))) return;
    }
    state.pendingPosts = structuredClone(pending);
  }
  state.members = [...members.values()];
  for (const m of state.members) {
    if (m.state === "working") m.state = state.done ? "waiting" : "paused";
  }
  return state;
}
