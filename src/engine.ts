import { randomUUID } from "node:crypto";
import { context, delivery, query, status } from "./board-pages.ts";
import { batch, channel, channelFor, checkModel, checkRoster, MAX_WORKERS, member, required, targets, worker } from "./roster.ts";
import { recipients, visible } from "./routing.ts";
import type { Add, BoardTools, ChannelSpec, Hooks, Member, Post, ReadSpec, State, WaitSpec } from "./types.ts";

const MAX_POST_BYTES = 8 * 1024;
const STALL_MS = 180_000;
const UUID = /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i;
const DONE = /^\[done\](?:\s|$)/i;

function checkWait(spec: WaitSpec): void {
  if (!spec || typeof spec !== "object" || Array.isArray(spec) ||
      (spec.since !== undefined && (!Number.isSafeInteger(spec.since) || spec.since < 0)) ||
      (spec.mentions_only !== undefined && typeof spec.mentions_only !== "boolean")) {
    throw new Error("Use a nonnegative post ID for since and a boolean for mentions_only.");
  }
}

function message(text: string): string {
  required(text, "Message");
  if (Buffer.byteLength(JSON.stringify(text)) > MAX_POST_BYTES) {
    throw new Error("Message exceeds 8 KiB when quoted; split it into smaller posts.");
  }
  return text; // Leading indentation can denote a Markdown code block.
}

function short(text: string, length: number): string {
  return text.replace(/[\s\p{Cc}]+/gu, " ").trim().slice(0, length);
}

// Strings are private user messages. They never enter State or share a prompt with public posts.
type Input = Post | string;
interface Inbox {
  queue: Input[];
  /** Prefix retained for retry until the current turn succeeds. */
  inFlight: number;
  /** Default wait boundary, captured before a turn can miss posts while busy. */
  start: number;
  /** A repeated wait with a stale since must not wake on the same context again. */
  contextThrough: number;
  /** Sparse reads since the last turn, independent of the contiguous cursor. */
  read: Set<number>;
  /** Only an explicit board post replaces a worker's plain-text report. */
  posted: boolean;
}

function inbox(start: number): Inbox {
  return { queue: [], inFlight: 0, start, contextThrough: 0, read: new Set(), posted: false };
}

export class Swarm {
  readonly state: State;
  private readonly hooks: Hooks;
  private readonly lead: Member;
  private readonly cursors: Record<string, number>;
  private readonly inbox = new Map<Member, Inbox>();
  private readonly active = new Map<Member, AbortController>();
  private disposed = false;
  private armed = false;
  private timer?: NodeJS.Timeout;

  static initial(goal: string, model: string): State {
    goal = required(goal, "Swarm goal");
    checkModel(model);
    return {
      id: randomUUID(), title: short(goal, 72), goal, done: false, posts: [], cursors: {}, pendingPosts: {},
      members: [
        { name: "coordinator", role: "coordinator", state: "waiting", model, brief: goal },
        { name: "monitor", role: "monitor", state: "waiting", model: "local/monitor", brief: "Flag a stalled swarm." },
      ],
    };
  }

  constructor(state: State, hooks: Hooks) {
    if (typeof state.id !== "string" || !UUID.test(state.id)) throw new Error("Invalid swarm ID.");
    this.state = state;
    this.hooks = hooks;
    this.cursors = state.cursors ??= {};
    if (typeof state.done !== "boolean" || (state.stopped !== undefined && typeof state.stopped !== "boolean")) {
      throw new Error("Invalid swarm lifecycle.");
    }
    checkRoster(state);
    this.lead = member(state.members, "coordinator");

    // Restoring history must not start a model or timer. Rebuild undelivered public mail,
    // but require a new explicit event before handing it to the runtime.
    for (const m of state.members) {
      if (m.wait !== undefined) checkWait(m.wait);
      if (m.state === "working") {
        m.state = worker(m) && !state.stopped ? "paused" : "waiting";
        if (m.state === "paused") m.error = "Interrupted; mention this member to resume.";
      }
      if (!Object.hasOwn(this.cursors, m.name)) this.cursors[m.name] = 0;
      const cursor = this.cursors[m.name];
      if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > state.posts.length) throw new Error("Invalid board cursor.");
      this.inbox.set(m, inbox(state.posts.length));
    }
    const pending = state.pendingPosts;
    for (const [i, post] of state.posts.entries()) {
      if (post.id !== i + 1 || !Number.isFinite(new Date(post.time).getTime()) || !Array.isArray(post.to) ||
          post.to.length > MAX_WORKERS + 1 || post.from !== member(state.members, post.from).name ||
          (post.channel !== undefined && channelFor(state, post.channel) !== post.channel)) {
        throw new Error("Invalid board post.");
      }
      message(post.text);
      for (const name of new Set(post.to)) {
        const recipient = member(state.members, name);
        if (recipient.name !== name) throw new Error("Invalid board recipient.");
        // Only legacy snapshots lack a record of exact pending deliveries.
        if (pending === undefined && (recipient === this.lead || recipient.state === "paused") && post.id > this.cursors[name]) {
          this.inbox.get(recipient)!.queue.push(post);
        }
      }
    }
    if (pending === undefined) {
      this.snapshotPending();
      return;
    }
    if (!pending || typeof pending !== "object" || Array.isArray(pending)) throw new Error("Invalid pending posts.");
    for (const [name, ids] of Object.entries(pending)) {
      const m = member(state.members, name);
      if (name !== m.name || !Array.isArray(ids) || m.role === "monitor" || m.state === "killed") {
        throw new Error("Invalid pending recipient.");
      }
      let previous = 0;
      for (const id of ids) {
        if (!Number.isSafeInteger(id) || id <= previous || !state.posts[id - 1]?.to.includes(name)) {
          throw new Error(`Invalid pending post for @${name}.`);
        }
        this.inbox.get(m)!.queue.push(state.posts[id - 1]);
        previous = id;
      }
    }
  }

  /** Reset delivery only after the stopped snapshot, including its old queues, passed validation. */
  recover(): void {
    if (this.disposed || !this.state.stopped) throw new Error("Expected a stopped swarm.");
    this.state.stopped = this.state.done = false;
    delete this.lead.progress;
    for (const m of this.state.members) {
      delete m.wait;
      if (m.state === "killed") continue;
      m.state = "waiting";
      delete m.error;
      // A passive stop can retain mail. A new DM or wait must not drain pre-stop work.
      this.cursors[m.name] = this.state.posts.length;
      this.inbox.set(m, inbox(this.state.posts.length));
    }
    this.state.pendingPosts = {};
  }

  private snapshotPending(): void {
    const pending: Record<string, number[]> = {};
    for (const [m, { queue }] of this.inbox) {
      const ids = queue.flatMap(item => typeof item === "string" ? [] : [item.id]);
      if (ids.length) pending[m.name] = ids;
    }
    this.state.pendingPosts = pending;
  }

  private live(): void {
    if (this.disposed || this.state.stopped) throw new Error("Swarm is closed.");
  }

  private actor(name: string): Member {
    this.live();
    const m = member(this.state.members, name);
    if (m.state === "killed" || m.role === "monitor") throw new Error(`@${m.name} is not active.`);
    return m;
  }

  add(spec: Add, actor = "coordinator"): string {
    const owner = this.actor(actor);
    const members = batch(this.state, spec, owner);
    const posts = members.map(m => message(`@${m.name} ${m.role} brief: ${m.brief}`));
    const { warning } = recipients(owner.name, spec.brief, [...this.state.members, ...members], this.state.channels);
    for (const [i, m] of members.entries()) {
      this.state.members.push(m);
      this.cursors[m.name] = this.state.posts.length;
      this.inbox.set(m, inbox(this.state.posts.length));
      // Other mentions in a public brief are context, never extra assignments.
      this.publish(owner.name, posts[i], [m], m.channels?.[0]);
    }
    this.changed();
    return `Added and briefed @${members.map(m => m.name).join(", @")}.${warning}`;
  }

  model(target: string, model: string, actor = "coordinator"): string {
    const owner = this.actor(actor);
    checkModel(model);
    const members = targets(this.state.members, target, owner, true);
    const busy = members.find(m => m !== owner && m.state === "working");
    if (busy) throw new Error(`@${busy.name} is working. Switch models only while waiting or paused.`);
    for (const m of members) {
      if (m.model === model) continue;
      m.model = model;
      if (m.state === "paused") {
        this.armed = true;
        this.schedule(m, true);
      }
    }
    this.changed();
    return `Set @${members.map(m => m.name).join(", @")} to ${model} on next wake.`;
  }

  kill(target: string, actor = "coordinator"): string {
    const members = targets(this.state.members, target, this.actor(actor));
    for (const m of members) {
      m.state = "killed";
      delete m.wait;
      this.inbox.delete(m);
      this.active.get(m)?.abort();
      this.active.delete(m);
    }
    this.changed();
    return `Killed @${members.map(m => m.name).join(", @")} permanently.`;
  }

  channel(spec: ChannelSpec, actor = "coordinator"): string {
    const result = channel(this.state, spec, this.actor(actor));
    if (spec.op !== "list") this.changed();
    return result;
  }

  title(text: string): void {
    this.live();
    this.state.title = short(required(text, "Title"), 80);
    this.changed();
  }

  direct(name: string, text: string): void {
    this.live();
    const m = member(this.state.members, name);
    if (!worker(m) || m.state === "killed") throw new Error("Direct messages require one live worker or verifier.");
    const { queue } = this.inbox.get(m)!;
    // A private correction must be able to unblock a failed turn before we replay it.
    if (m.state === "paused") queue.unshift(message(text));
    else queue.push(message(text));
    this.schedule(m);
    this.changed();
  }

  board(name: string): BoardTools {
    const m = member(this.state.members, name);
    return {
      post: (text, progress, channel) => {
        this.actor(m.name);
        const body = message(text);
        const destination = channelFor(this.state, channel ?? m.channels?.[0] ?? "main", true);
        const { to, warning, mentioned, monitor } = recipients(m.name, body, this.state.members, this.state.channels);
        const note = progress === undefined ? undefined : short(required(progress, "Progress"), 80);
        if (m === this.lead && DONE.test(body) && !mentioned) {
          const post = this.complete(body, destination);
          return `Posted #${post.id}.`;
        }
        if (note) m.progress = note;
        else if (worker(m) && /^(?:@#?[\w-]+\s+)*\[done\](?:\s|$)/i.test(body)) m.progress = "done";
        if (monitor) this.armed = true;
        const post = this.publish(m.name, body, to, destination);
        this.inbox.get(m)!.posted = true;
        this.changed();
        return `Posted #${post.id}${to.length ? ` to @${post.to.join(", @")}` : ""}.${warning}`;
      },
      read: (after = this.cursors[m.name], limit) => this.read(m, { after, limit }),
      query: spec => this.read(m, spec),
      status: () => status(this.state),
      wait: spec => this.wait(m, spec),
      manage: async input => {
        this.actor(m.name);
        if (worker(m) && (input.action === "finish" || input.action === "title")) {
          throw new Error("Only the coordinator may title or finish the swarm.");
        }
        if (!this.hooks.manage) throw new Error("Swarm management is unavailable.");
        return this.hooks.manage(m.name, input);
      },
    };
  }

  private waitBoundary(m: Member, since: number): number {
    const { posts } = this.state;
    const { contextThrough, read } = this.inbox.get(m)!;
    since = Math.max(since, contextThrough, this.cursors[m.name]);
    // Sparse reads are transient. Persist the acknowledged prefix in the wait,
    // stopping at the first unseen context. Addressed mail has its own queue.
    while (since < posts.length && !context(m, posts[since], read)) since++;
    return since;
  }

  private wait(m: Member, spec: WaitSpec): string {
    this.actor(m.name);
    checkWait(spec);
    const box = this.inbox.get(m)!;
    const since = this.waitBoundary(m, spec.since ?? box.start);
    const mentions_only = spec.mentions_only ?? true;
    m.wait = { since, mentions_only };
    // Busy workers re-check in drain. Pi owns the coordinator's turn, so a late
    // registration can also find matching posts with no engine delivery in flight.
    if (!this.active.has(m) && m.state !== "paused" && (box.queue.length || (!mentions_only && since < this.state.posts.length))) {
      this.schedule(m);
    }
    this.changed();
    return `Waiting for ${mentions_only ? "a mention" : "a board post"} or direct input.`;
  }

  private advance(m: Member, posts: Post[]): boolean {
    const before = this.cursors[m.name];
    let cursor = before;
    for (const post of posts) {
      while (cursor + 1 < post.id && !visible(m, this.state.posts[cursor])) cursor++;
      if (post.id === cursor + 1) cursor++;
    }
    this.cursors[m.name] = cursor;
    // A DM leaves the wait active, and a sparse read can advance it alone.
    const since = m.wait?.since;
    if (m.wait) m.wait.since = this.waitBoundary(m, since ?? 0);
    return cursor !== before || m.wait?.since !== since;
  }

  private read(m: Member, spec: ReadSpec): string {
    if (spec.status) return status(this.state);
    const { text, entries } = query(this.state, m, spec);
    if (entries.length && !this.disposed && !this.state.stopped && m.state !== "killed") {
      // A sparse read can consume queued mentions, but never the in-flight
      // assignment: that turn might still fail and need to be retried.
      const { queue, inFlight, read } = this.inbox.get(m)!;
      const before = queue.length;
      const seen = new Set(entries.map(post => post.id));
      if (m.state === "working" || m.wait) for (const id of seen) read.add(id);
      for (let i = queue.length - 1; i >= inFlight; i--) {
        const item = queue[i];
        if (typeof item !== "string" && seen.has(item.id)) queue.splice(i, 1);
      }
      if (spec.seqs) entries.sort((a, b) => a.id - b.id);
      if (this.advance(m, entries) || queue.length !== before) this.changed();
    }
    return text;
  }

  private append(from: string, text: string, recipients: Member[], channel?: string): Post {
    const post: Post = { id: this.state.posts.length + 1, time: Date.now(), from, text, to: recipients.map(m => m.name) };
    if (channel) post.channel = channel;
    this.state.posts.push(post);
    return post;
  }

  private publish(from: string, text: string, recipients: Member[], channel?: string): Post {
    this.reopen();
    const post = this.append(from, text, recipients, channel);
    for (const m of recipients) {
      this.inbox.get(m)!.queue.push(post);
      this.schedule(m);
    }
    for (const m of this.state.members) {
      if (m.wait?.mentions_only === false && m.state !== "paused" && m.state !== "killed" &&
          post.id > (m.wait.since ?? 0) && context(m, post, this.inbox.get(m)!.read)) this.schedule(m);
    }
    if (recipients.some(worker)) this.armed = true;
    return post;
  }

  private schedule(m: Member, resume = false): void {
    if (this.active.has(m)) return;
    const controller = new AbortController();
    this.active.set(m, controller);
    if (worker(m)) {
      m.state = "working";
      delete m.error;
      if (m.progress === "done") delete m.progress;
    }
    queueMicrotask(() => void this.drain(m, controller.signal, resume));
  }

  private async drain(m: Member, signal: AbortSignal, resume: boolean): Promise<void> {
    if (signal.aborted) return;
    const inbox = this.inbox.get(m)!;
    const { queue } = inbox;
    while (queue.length || resume || m.wait?.mentions_only === false) {
      const first = queue[0];
      const direct = typeof first === "string";
      const batch = direct ? undefined : delivery(queue, m, this.state.posts, inbox.read);
      if (!direct && !batch?.entries.length && !resume) break;
      const prompt = direct ? `Private user message to @${m.name} only. Keep the message and your reply off the board.\n${JSON.stringify(first)}` :
        batch?.entries.length ? batch.text : "Swarm resumed on a new model. Continue your assignment using your existing conversation and the public board.";
      const waiting = m.wait;
      const previous = inbox.contextThrough;
      const start = this.state.posts.length;
      if (!direct) {
        delete m.wait;
        if (waiting) inbox.contextThrough = start;
      }
      // Steering the busy coordinator is not the start of a new Pi turn.
      if (m !== this.lead || m.state !== "working") {
        inbox.start = batch?.entries.at(-1)?.id ?? start;
        if (!direct) inbox.read.clear();
      }
      if (worker(m) && m.progress === "done") delete m.progress;
      inbox.inFlight = batch?.count ?? 1;
      resume = false;
      try {
        if (m === this.lead) {
          // Pi owns the coordinator turn and can steer it even when it's busy.
          this.hooks.wake(prompt);
        } else {
          inbox.posted = false;
          const result = await this.hooks.run(m, prompt, signal, this.board(m.name));
          if (signal.aborted) return;
          if (batch?.entries.length && !m.wait && !inbox.posted && result?.trim()) {
            // A worker may answer instead of posting or parking. Do not interpret
            // incidental mentions in that answer as requests to run more agents.
            const text = `@coordinator ${result.trim()}`;
            this.publish(m.name, Buffer.byteLength(JSON.stringify(text)) <= MAX_POST_BYTES ? text :
              "@coordinator Reply too long for the board; request a short report.", [this.lead], m.channels?.[0]);
          }
        }
        if (signal.aborted) return;
        queue.splice(0, inbox.inFlight);
        if (batch) this.advance(m, batch.entries);
        inbox.inFlight = 0;
        if (queue.length) this.changed();
        if (signal.aborted) return;
      } catch (error) {
        if (signal.aborted) return;
        inbox.inFlight = 0;
        inbox.contextThrough = previous;
        if (waiting) m.wait = waiting;
        else delete m.wait;
        const detail = direct ? "Private turn failed." : short(error instanceof Error ? error.message : String(error), 300);
        if (m === this.lead) {
          this.notify(`Could not wake the coordinator: ${detail}`);
        } else {
          m.state = "paused";
          m.error = detail;
          this.publish(m.name, `@coordinator Paused: ${detail} Switch model or reassign; do not retry in a loop.`, [this.lead], m.channels?.[0]);
          this.notify(`@${m.name} paused: ${detail}`);
        }
        break;
      }
    }
    if (signal.aborted) return;
    this.active.delete(m);
    if (worker(m) && m.state === "working") m.state = "waiting";
    this.changed();
  }

  interruptCoordinator(): void {
    // A deliberate interruption isn't a stall. New assignments can arm the monitor again.
    this.armed = false;
    clearTimeout(this.timer);
    this.coordinator(false);
  }

  coordinator(working: boolean): void {
    if (this.disposed || this.state.stopped) return;
    const state = working ? "working" : "waiting";
    if (this.lead.state !== state) {
      if (working) this.inbox.get(this.lead)!.start = this.state.posts.length;
      this.lead.state = state;
      this.changed();
    }
  }

  private notify(text: string): void {
    if (this.disposed) return;
    try {
      this.hooks.notify(text);
    } catch {
      // A failed UI notification must not strand a running member or restart it.
    }
  }

  private changed(): void {
    if (this.disposed) return;
    clearTimeout(this.timer);
    const { members, done } = this.state;
    if (this.armed && !done && !this.active.size && !members.some(m => m.state === "working") &&
        members.some(m => worker(m) && m.state === "waiting")) {
      this.timer = setTimeout(() => {
        // Acknowledging a stall must not create a recurring paid polling loop.
        this.armed = false;
        this.publish("monitor", "[stall] @coordinator Everyone is quiet. Check blockers, assign the next step or finish.", [this.lead]);
        this.changed();
      }, STALL_MS);
      this.timer.unref();
    }
    this.snapshotPending();
    try {
      this.hooks.changed(this.state);
    } catch (error) {
      this.notify(`Could not save or display the swarm: ${String(error)}`);
    }
  }

  private reopen(): void {
    if (!this.state.done) return;
    this.state.done = false;
    if (this.lead.progress === "done") delete this.lead.progress;
  }

  followUp(): void {
    this.live();
    this.reopen();
    delete this.lead.wait;
    const box = this.inbox.get(this.lead)!;
    box.start = this.state.posts.length;
    box.read.clear();
    this.changed();
  }

  private complete(text: string, channel?: string): Post {
    // Completion is a marker, not a broadcast, even to waiters listening to all posts.
    const post = this.append(this.lead.name, text, [], channel);
    this.armed = false;
    this.state.done = true;
    this.lead.progress = "done";
    this.changed();
    return post;
  }

  finish(summary: string): void {
    this.live();
    const body = required(summary, "Summary");
    this.complete(message(DONE.test(body) ? body : `[done] ${body}`), this.lead.channels?.[0]);
  }

  stop(summary: string): void {
    this.live();
    this.append(this.lead.name, message(summary), []);
    this.state.done = this.state.stopped = true;
    this.lead.progress = "stopped";
    for (const m of this.state.members) delete m.wait;
    this.shutdown();
    this.changed();
  }

  dispose(): void {
    this.disposed = true;
    this.shutdown();
  }

  private shutdown(): void {
    clearTimeout(this.timer);
    this.armed = false;
    for (const controller of this.active.values()) controller.abort();
    this.active.clear();
    this.inbox.clear();
    for (const m of this.state.members) if (m.state === "working") m.state = "waiting";
  }
}
