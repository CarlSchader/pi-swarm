import { channelName, matches } from "./routing.ts";
import type { Add, ChannelSpec, Member, State, Workspace } from "./types.ts";

const MAX_BATCH = 8;
export const MAX_WORKERS = 16;
const MAX_HELPERS = 16; // Lifetime, including killed helpers.
const MAX_HELPER_DEPTH = 2;
const NAME = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const RESERVED = new Set(["all", "coordinator", "monitor", "name", "mention"]);

export function worker(m: Member): boolean {
  return m.role === "worker" || m.role === "verifier";
}

function checkName(name: string): void {
  if (typeof name !== "string" || name.length > 32 || !NAME.test(name) || RESERVED.has(name)) {
    throw new Error("Use a unique, non-reserved lowercase name starting with a letter (letters, digits, hyphens; max 32).");
  }
}

export function checkModel(model: string): void {
  if (typeof model !== "string" || model.length > 200 || !/^[^/\s\p{Cc}]+\/[^\s\p{Cc}]+$/u.test(model)) {
    throw new Error("Expected a model in provider/id form.");
  }
}

export function required(text: string | undefined, field: string): string {
  if (typeof text !== "string" || !text.trim()) throw new Error(`${field} must not be empty.`);
  return text.trim();
}

function bare(name: string): string {
  return required(name, "Name").replace(/^@/, "").toLowerCase();
}

export function member(roster: Member[], name: string): Member {
  const key = bare(name);
  const found = roster.find(m => m.name === key);
  if (!found) throw new Error(`Unknown member: ${name}`);
  return found;
}

export function targets(roster: Member[], target: string, actor: Member, allowSelf = false): Member[] {
  const name = bare(target);
  const targets = roster.filter(m => worker(m) && matches(m, name) && (actor.role === "coordinator" ||
    m.owner === actor.name || (allowSelf && m === actor && name === actor.name)));
  if (!targets.length) throw new Error(`No live worker or group managed by @${actor.name}: ${target}`);
  return targets;
}

function helper(m: Member): boolean {
  return !!m.owner && m.owner !== "coordinator";
}

function checkDepth(roster: Member[], owner: Member) {
  for (let depth = 0; worker(owner); depth++) {
    if (depth >= MAX_HELPER_DEPTH) throw new Error(`At most ${MAX_HELPER_DEPTH} helper generations per worker.`);
    owner = member(roster, owner.owner ?? "coordinator");
  }
}

function forkSource(roster: Member[], owner: Member, name?: string): string | undefined {
  if (name === undefined) return;
  const source = member(roster, name);
  if (source.role === "monitor" || (worker(owner) && source !== owner && source.owner !== owner.name)) {
    throw new Error("Fork only your own conversation or one of your direct helpers.");
  }
  return source.name;
}

export function workspace(m: Add | Member): Workspace {
  if (m.workspace !== undefined && !["inherit", "share", "branch"].includes(m.workspace)) throw new Error("Invalid workspace.");
  if ([m.isolated, m.readOnly].some(v => v !== undefined && typeof v !== "boolean")) throw new Error("Invalid worker permissions.");
  if (m.workspace === "branch") return "branch";
  return m.isolated || m.workspace === "share" ? "share" : "inherit";
}

function childWorkspace(owner: Member, spec: Add | Member): Workspace {
  const parent = workspace(owner);
  const requested = workspace(spec);
  // An isolated owner cannot give helpers access to the original checkout.
  return requested === "inherit" || parent === "branch" ? parent : requested;
}

export function channelFor(state: State, name: string, writing = false): string | undefined {
  const key = channelName(name);
  if (key === "main") return;
  const channel = state.channels?.find(c => c.name === key);
  if (!channel) throw new Error(`Unknown channel: #${key}`);
  if (writing && channel.archived) throw new Error(`Archived channel #${key} is read-only.`);
  return key;
}

function subscriptions(state: State, names: string[]): string[] {
  if (!Array.isArray(names)) throw new Error("Expected an array of channels.");
  const channels = names.map(name => {
    const channel = channelFor(state, name, true);
    if (!channel) throw new Error("Everyone sees #main; subscribe to named channels only.");
    return channel;
  });
  return [...new Set(channels)];
}

/** Validate all members and permissions before publishing any assignments. */
export function batch(state: State, spec: Add, owner: Member): Member[] {
  const { name, count = 1, role = "worker", model = owner.model } = spec;
  checkName(name);
  checkModel(model);
  if (role !== "worker" && role !== "verifier") throw new Error("Only workers and verifiers can be added.");
  if (!Number.isInteger(count) || count < 1 || count > MAX_BATCH) throw new Error(`Count must be 1–${MAX_BATCH}.`);
  const roster = state.members;
  if (roster.filter(m => worker(m) && m.state !== "killed").length + count > MAX_WORKERS) {
    throw new Error(`At most ${MAX_WORKERS} live workers and verifiers.`);
  }
  if (worker(owner) && roster.filter(helper).length + count > MAX_HELPERS) {
    throw new Error(`At most ${MAX_HELPERS} helpers over the lifetime of a swarm.`);
  }
  checkDepth(roster, owner);
  const brief = required(spec.brief, "Brief");
  const forkFrom = forkSource(roster, owner, spec.forkFrom);
  const mode = childWorkspace(owner, spec);
  const channels = subscriptions(state, spec.channels ?? owner.channels ?? []);
  const group = count > 1 ? name : undefined;
  const members: Member[] = Array.from({ length: count }, (_, i) => ({
    name: group ? `${group}-${i + 1}` : name, group, role, model, brief, forkFrom, state: "waiting",
    owner: owner.name, workspace: mode, isolated: mode !== "inherit", readOnly: owner.readOnly || spec.readOnly,
    channels: [...channels],
  }));
  // Reserve a group's numbered prefix, even for retired members or indices outside this batch.
  for (const candidate of [name, ...members.map(m => m.name)]) {
    checkName(candidate);
    const prefix = candidate.replace(/-\d+$/, "");
    if (roster.some(m => m.name === candidate || m.group === candidate || m.group === prefix ||
        (group && m.name.replace(/-\d+$/, "") === group))) {
      throw new Error(`Member or group @${candidate} already exists; names cannot be reused.`);
    }
  }
  return members;
}

export function checkRoster(state: State) {
  const { members, channels = [] } = state;
  if (member(members, "coordinator").role !== "coordinator" || member(members, "monitor").role !== "monitor" ||
      new Set(members.map(m => m.name)).size !== members.length || members.filter(helper).length > MAX_HELPERS ||
      members.filter(m => worker(m) && m.state !== "killed").length > MAX_WORKERS) throw new Error("Invalid swarm roster.");
  if (new Set(channels.map(c => c.name)).size !== channels.length) throw new Error("Duplicate channel.");
  for (const c of channels) {
    const creator = member(members, c.creator);
    if (creator.name !== c.creator || creator.role === "monitor" || c.name === "main" || channelName(c.name) !== c.name ||
        (c.archived !== undefined && typeof c.archived !== "boolean") || (c.topic !== undefined && typeof c.topic !== "string")) {
      throw new Error("Invalid channel.");
    }
  }
  // Owners and fork sources always predate the member, even when later retired.
  const earlier: Member[] = [];
  for (const m of members) {
    if (!["working", "waiting", "paused", "killed"].includes(m.state)) throw new Error("Invalid member state.");
    if (m.channels !== undefined && subscriptions(state, m.channels).join() !== m.channels.join()) {
      throw new Error("Invalid subscriptions.");
    }
    if (worker(m)) {
      checkName(m.name);
      checkModel(m.model);
      if (m.group !== undefined) checkName(m.group);
      const owner = member(earlier, m.owner ?? "coordinator");
      const mode = workspace(m);
      if (owner.role === "monitor" || (m.owner !== undefined && owner.name !== m.owner) || (owner.readOnly && !m.readOnly) ||
          (m.workspace !== undefined && m.workspace !== mode) || (m.isolated !== undefined && m.isolated !== (mode !== "inherit")) ||
          childWorkspace(owner, m) !== mode || forkSource(earlier, owner, m.forkFrom) !== m.forkFrom) {
        throw new Error("Invalid member ownership or permissions.");
      }
      checkDepth(earlier, owner);
    } else if ((m.role !== "coordinator" && m.role !== "monitor") || m.name !== m.role || m.state === "killed" ||
        m.owner !== undefined || m.forkFrom !== undefined || (m.role === "monitor" && (m.wait || m.channels?.length))) {
      throw new Error("Unexpected member role.");
    }
    earlier.push(m);
  }
}

export function channel(state: State, spec: ChannelSpec, actor: Member): string {
  const channels = state.channels ?? [];
  if (spec.op === "list") return ["#main (everyone)", ...channels.map(c => {
    const members = state.members.filter(m => m.state !== "killed" && m.channels?.includes(c.name));
    return `#${c.name}${c.archived ? " (archived)" : ""} by @${c.creator}${c.topic ? ` · ${c.topic}` : ""}` +
      (members.length ? ` · @${members.map(m => m.name).join(", @")}` : "");
  })].join("\n");
  const name = channelName(required(spec.channel, "Channel"));
  if (name === "main") throw new Error("#main is always available to everyone.");
  const found = channels.find(c => c.name === name);
  if (spec.op === "create") {
    if (found) throw new Error(`Channel #${name} already exists.`);
    const topic = spec.topic === undefined ? undefined : required(spec.topic, "Topic").replace(/\s+/g, " ").slice(0, 200);
    (state.channels ??= []).push({ name, creator: actor.name, topic });
    return `Created #${name}.`;
  }
  if (!found) throw new Error(`Unknown channel: #${name}`);
  if (found.archived) throw new Error(`Archived channel #${name} is read-only.`);
  if (spec.op === "archive") {
    if (actor.role !== "coordinator" && found.creator !== actor.name) throw new Error("Only the creator or coordinator can archive a channel.");
    found.archived = true;
    for (const m of state.members) if (m.channels) m.channels = m.channels.filter(c => c !== name);
    return `Archived #${name}.`;
  }
  if (spec.op !== "subscribe" && spec.op !== "unsubscribe") throw new Error("Invalid channel operation.");
  const members = spec.name === undefined ? [actor] : targets(state.members, spec.name, actor, true);
  for (const m of members) {
    const previous = m.channels ?? [];
    m.channels = spec.op === "subscribe" ? [...new Set([...previous, name])] : previous.filter(c => c !== name);
  }
  return `${spec.op === "subscribe" ? "Subscribed" : "Unsubscribed"} @${members.map(m => m.name).join(", @")} · #${name}.`;
}
