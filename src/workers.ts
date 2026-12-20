import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  getAgentDir, SessionManager, type ExtensionContext, type RpcExtensionUIResponse,
} from "@earendil-works/pi-coding-agent";
import { boardTools } from "./member.ts";
import type { BoardTools, Member, Workspace } from "./types.ts";
import { runPi, visibleText, type Dialog, type UsageRecord } from "./worker-rpc.ts";
import type { WorkerPolicy } from "./worker-policy.ts";
import { discard, isolate } from "./workspace.ts";

export { capturePolicy, type WorkerPolicy } from "./worker-policy.ts";

interface Options {
  id: string;
  /** Capture once at coordinator session_start, not when /swarm is invoked. */
  policy?: WorkerPolicy;
  tools: string[];
  usage: (record: UsageRecord) => void;
  changed: () => void;
}

interface Question {
  name: string;
  request: Dialog;
  send: (reply: RpcExtensionUIResponse) => void;
  controller: AbortController;
  timer?: NodeJS.Timeout;
}

const memberExtension = fileURLToPath(new URL("./member.ts", import.meta.url));
const validName = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

function storage(create: boolean, ...parts: string[]) {
  const agent = resolve(getAgentDir());
  if (create) mkdirSync(agent, { recursive: true, mode: 0o700 });
  if (!lstatSync(agent, { throwIfNoEntry: false })) return;
  let dir = realpathSync(agent);
  for (const part of ["swarm", ...parts]) {
    dir = join(dir, part);
    if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = lstatSync(dir, { throwIfNoEntry: false });
    if (!stat) return;
    if (!stat.isDirectory()) throw new Error(`Unsafe swarm directory: ${dir}`);
  }
  return dir;
}

function directory(id: string, name: string, create = false) {
  if (typeof name !== "string" || !validName.test(name)) throw new Error("Invalid swarm member name");
  return storage(create, id, name);
}

// A name is never reused within a swarm. Consume its one chance to capture
// @coordinator before even checking cancellation or setting up worker storage.
// Keep only an empty marker, outside the possibly failed worker directory.
function claimCoordinatorFork(id: string, name: string) {
  const root = storage(true, id)!;
  try {
    closeSync(openSync(join(root, `.${name}.fork`), "wx", 0o600));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
  // Older attempts may have left a directory without a recording or marker.
  return !lstatSync(join(root, name), { throwIfNoEntry: false });
}

function sessionFile(dir: string) {
  const files = readdirSync(dir).filter(file => file.endsWith(".jsonl"));
  if (!files.length) return;
  const file = join(dir, files[0]);
  const stat = lstatSync(file);
  if (files.length !== 1 || !stat.isFile() || stat.nlink !== 1) throw new Error(`Invalid worker recording: ${dir}`);
  return file;
}

// CLI --fork copies the entire session file, including abandoned branches,
// extension state and the coordinator's loadout. Fork only the active, edited
// conversation from Pi itself. No board-provided value is a session path.
function captureCoordinator(ctx: ExtensionContext) {
  const parentSession = ctx.sessionManager?.getSessionFile();
  const stat = parentSession && lstatSync(parentSession, { throwIfNoEntry: false });
  if (!parentSession || !stat || !stat.isFile() || stat.nlink !== 1) {
    throw new Error("Forking @coordinator requires a saved Pi conversation (not --no-session)");
  }
  const messages = ctx.sessionManager.buildSessionProjection().messages.filter(m => m.role !== "system");
  const last = messages.at(-1);
  // The add call itself has no tool result yet and belongs to the lead.
  if (last?.role === "assistant" && last.content.some(part => part.type === "toolCall")) messages.pop();
  return { parentSession, messages: structuredClone(messages) };
}

function forkCoordinator(snapshot: ReturnType<typeof captureCoordinator>, cwd: string, dir: string, id: string) {
  const child = SessionManager.create(cwd, dir, { id, parentSession: snapshot.parentSession });
  for (const message of snapshot.messages) {
    if (message.role === "compactionSummary" || message.role === "branchSummary") {
      child.appendMessage({ role: "user", content: `Earlier conversation summary: ${message.summary}`, timestamp: message.timestamp });
    } else if (message.role === "custom") {
      child.appendMessage({ role: "user", content: message.content, timestamp: message.timestamp });
    } else if (message.role === "toolResult") {
      child.appendMessage({ ...message, details: undefined, nestedCalls: undefined });
    } else if (message.role !== "bashExecution" || !message.excludeFromContext) child.appendMessage(message);
  }
  const recording = sessionFile(dir);
  if (!recording) throw new Error("No coordinator conversation to fork on this branch");
  return recording;
}

function record(lines: string[], message: AgentMessage) {
  if (message.role !== "assistant" && message.role !== "user" && message.role !== "toolResult") return;
  const text = visibleText(message).trim();
  if (message.role === "toolResult") {
    lines.push(`${message.toolName} ${message.isError ? "failed" : "returned"}: ${text.slice(0, 500)}`);
  } else if (text) lines.push(`${message.role}: ${text.slice(0, 4000)}`);
  if (message.role === "assistant") {
    for (const part of message.content) {
      if (part.type !== "toolCall") continue;
      const { path, command, pattern, text } = part.arguments;
      const description = [command, path, pattern, text].find(value => typeof value === "string");
      lines.push(`→ ${part.name}${description ? ` ${description.slice(0, 300)}` : ""}`);
    }
  }
  if (lines.length > 250) lines.splice(0, lines.length - 250);
}

// Transcripts are a bounded view. Pi retains the full session for model context.
function history(file: string) {
  const lines: string[] = [];
  const fd = openSync(file, "r");
  try {
    const size = fstatSync(fd).size;
    const bytes = Buffer.alloc(Math.min(size, 2 * 1024 ** 2));
    const read = readSync(fd, bytes, 0, bytes.length, size - bytes.length);
    for (const line of bytes.toString("utf8", 0, read).split("\n")) {
      try {
        const entry = JSON.parse(line);
        if (entry.type === "message") record(lines, entry.message);
      } catch { /* A partial first or in-flight last line isn't a message. */ }
    }
    return lines;
  } finally { closeSync(fd); }
}

// Render control characters visibly in permission prompts rather than letting
// tool arguments hide or rewrite the action being approved.
function safe(text: string) {
  return text.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

export class Workers {
  private readonly ctx: ExtensionContext;
  private readonly options: Options;
  private readonly running = new Map<string, { controller: AbortController; done: Promise<string | undefined> }>();
  private readonly removed = new Map<string, Promise<void>>();
  private readonly limits = new Map<string, { workspace: Workspace; readOnly: boolean }>();
  private readonly logs = new Map<string, string[]>();
  private readonly questions = new Set<Question>();
  private answering?: Question;
  private disposed = false;

  constructor(ctx: ExtensionContext, options: Options) {
    if (typeof options.id !== "string" || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(options.id)) {
      throw new Error("Invalid swarm ID");
    }
    this.ctx = ctx;
    this.options = { ...options, tools: [...options.tools] };
  }

  async run(member: Member, prompt: string, signal: AbortSignal, tools: BoardTools): Promise<string | undefined> {
    const { name } = member;
    if (this.disposed || this.removed.has(name) || member.state === "killed") throw new Error("Inactive swarm member");
    if (this.running.has(name)) throw new Error(`@${name} is already running`);
    const controller = new AbortController();
    const combined = AbortSignal.any([signal, controller.signal]);
    const done = this.start({ ...member }, prompt, combined, tools);
    this.running.set(name, { controller, done });
    try { return await done; }
    finally {
      this.running.delete(name);
      for (const q of this.questions) if (q.name === name) this.dismiss(q);
    }
  }

  private async start(member: Member, prompt: string, signal: AbortSignal, board: BoardTools) {
    const { name, role, model, forkFrom, owner = "coordinator" } = member;
    if ((role !== "worker" && role !== "verifier") || typeof name !== "string" || !validName.test(name) ||
        typeof owner !== "string" || !validName.test(owner) || owner === name ||
        (forkFrom !== undefined && (typeof forkFrom !== "string" || !validName.test(forkFrom) || forkFrom === name))) {
      throw new Error("Invalid worker");
    }
    if (owner !== "coordinator" && forkFrom === "coordinator") throw new Error("Helpers cannot fork @coordinator");
    const { id, policy } = this.options;
    const freshFork = forkFrom === "coordinator" && claimCoordinatorFork(id, name);
    signal.throwIfAborted();
    // The board persists inherited restrictions. Also enforce the actual
    // launching parent's limits here, even if a helper omits the options.
    const parent = this.limits.get(owner);
    const readOnly = !!(member.readOnly || parent?.readOnly);
    let workspace = member.workspace ?? "inherit";
    if (!["inherit", "share", "branch"].includes(workspace)) throw new Error("Invalid workspace mode");
    if (workspace === "inherit" && (member.isolated || parent?.workspace === "share")) workspace = "share";
    if (parent?.workspace === "branch") workspace = "branch";
    const isolated = workspace !== "inherit";
    const match = typeof model === "string" && /^([^-\s/][^\s/]*)\/([^-\s/][^\s]*)$/u.exec(model);
    if (!match) throw new Error("Expected a provider/model ID");
    const [, provider, modelId] = match;
    const matches = (m: { provider: string; id: string }) => m.provider === provider && m.id === modelId;
    const { scopedModels, modelRegistry, thinkingLevel } = this.ctx;
    if (!modelRegistry.getAvailable().some(matches) || (scopedModels.length && !scopedModels.some(item => matches(item.model)))) {
      throw new Error(`Unavailable worker model: ${model}`);
    }
    const core = readOnly ? ["read", "grep", "find", "ls"] : ["read", "grep", "find", "ls", "edit", "write", "bash", "powershell"];
    const tools = [...core.filter(tool => this.options.tools.includes(tool)), ...boardTools];
    if (board.manage) tools.push("swarm");
    if (!policy) throw new Error("Missing worker policy from session start");
    const sessionId = `${id}-${name}-worker`;
    const dir = directory(id, name, true)!;
    const file = sessionFile(dir);
    const args = [
      "--mode", "rpc", "--session-dir", dir, "--session-id", sessionId,
      "--provider", provider, "--model", modelId, "--tools", tools.join(","),
    ];
    if (thinkingLevel) args.push("--thinking", thinkingLevel);
    let recording = file;
    if (forkFrom && forkFrom !== "coordinator" && !file) {
      const source = directory(id, forkFrom);
      recording = source && sessionFile(source);
      if (!recording) throw new Error(`No conversation recorded for @${forkFrom}`);
      args.push("--fork", recording);
    }
    // Freeze the delegation boundary before workspace setup can yield to a follow-up.
    if (!file && forkFrom === "coordinator" && !freshFork) {
      throw new Error(`Original @coordinator snapshot unavailable for @${name}; create a fresh fork with a new name.`);
    }
    const snapshot = !file && freshFork ? captureCoordinator(this.ctx) : undefined;
    const cwd = workspace === "inherit" ? this.ctx.cwd : await isolate(this.ctx.cwd, dir, signal, workspace);
    signal.throwIfAborted();
    const launch = policy(this.ctx, cwd);
    if (file && SessionManager.findById(cwd, sessionId, dir) !== file) throw new Error("Worker session does not match this workspace");
    if (snapshot) recording = forkCoordinator(snapshot, cwd, dir, sessionId);
    if (!this.logs.has(name)) this.logs.set(name, recording ? history(recording) : []);
    const assignment = [
      `Swarm delivery to @${name} (${role}). Public brief from @${owner}${file ? " (context only, do not repeat completed work)" : ""}: ${JSON.stringify(member.brief)}`,
      member.channels?.length && `Subscribed channels (first is default): ${JSON.stringify(member.channels)}`,
      role === "verifier" && `Independently inspect diffs and check tests; send actionable findings to the author and evidence to @${owner}.`,
      forkFrom && `Your earlier history is forked from @${forkFrom}. You are now @${name}; use status for the current roster.`,
      readOnly && "Read-only assignment: do not modify files or execute commands.",
      isolated && `${workspace === "branch" ? "Independent local clone" : "Separate working copy"}: ${cwd}. Keep edits here. Report the path and how to integrate changes; coordinate landing before removal.`,
      prompt,
    ].filter(Boolean).join("\n");
    this.limits.set(name, { workspace, readOnly });
    args.push(...launch.args, "-e", memberExtension);
    return runPi({
      name, cwd, isolated, args, policyTag: launch.tag, tools, signal, board, sessionId, model, prompt: assignment, usage: this.options.usage,
      message: message => {
        record(this.logs.get(name)!, message);
        this.options.changed();
      },
      dialog: (request, send) => this.enqueue({ name, request, send, controller: new AbortController() }),
    });
  }

  transcript(name: string): string[] {
    if (!this.logs.has(name)) {
      const dir = directory(this.options.id, name);
      const file = dir && sessionFile(dir);
      if (file) this.logs.set(name, history(file));
    }
    return [...(this.logs.get(name) ?? [])];
  }

  pending(): number { return this.questions.size; }

  private enqueue(question: Question) {
    const { request, name, send } = question;
    if (!this.ctx.hasUI) return send({ type: "extension_ui_response", id: request.id, cancelled: true });
    this.questions.add(question);
    if ("timeout" in request && request.timeout) question.timer = setTimeout(() => this.dismiss(question), request.timeout);
    this.options.changed();
    if (!this.questions.has(question)) return;
    if (this.ctx.mode === "rpc") void this.answer();
    else this.ctx.ui.notify(`@${name} is waiting for your response (Alt+J).`, "info");
  }

  private dismiss(question: Question) {
    if (!this.questions.delete(question)) return;
    clearTimeout(question.timer);
    if (this.answering === question) this.answering = undefined;
    question.controller.abort();
    if (!this.disposed) this.options.changed();
  }

  async answer(): Promise<void> {
    const q = this.questions.values().next().value;
    if (!q || this.answering || this.disposed) return;
    this.answering = q;
    const { request, controller, name } = q;
    const { signal } = controller;
    const { ui } = this.ctx;
    const title = `@${name}: ${safe(request.title)}`;
    const base = { type: "extension_ui_response" as const, id: request.id };
    let reply: RpcExtensionUIResponse = { ...base, cancelled: true };
    try {
      if (request.method === "confirm") {
        reply = { ...base, confirmed: await ui.confirm(title, safe(request.message), { signal }) === true };
      } else {
        let value: string | undefined;
        if (request.method === "select") {
          const options = request.options.map(safe);
          const selected = await ui.select(title, options, { signal });
          if (selected !== undefined && options.indexOf(selected) === options.lastIndexOf(selected)) {
            value = request.options[options.indexOf(selected)];
          }
        } else {
          // Pi's editor has no cancellation hook. Use an abortable input and
          // show any draft as a hint, never as an implicit answer.
          const hint = request.method === "editor" ? request.prefill : request.placeholder;
          value = await ui.input(title, safe(hint ?? ""), { signal });
        }
        if (value !== undefined) reply = { ...base, value };
      }
    } catch (error) {
      if (!signal.aborted) ui.notify(`Could not answer @${name}: ${safe(String(error))}`, "error");
    } finally {
      if (!signal.aborted) q.send(reply);
      this.dismiss(q);
      if (!this.disposed && this.ctx.mode === "rpc" && this.pending()) void this.answer();
    }
  }

  remove(name: string): Promise<void> {
    const removal = this.removed.get(name) ?? this.release(name);
    this.removed.set(name, removal);
    return removal;
  }

  private async release(name: string) {
    const task = this.running.get(name);
    task?.controller.abort();
    await task?.done.catch(() => {}); // run() reports its own error to the engine
    const dir = directory(this.options.id, name);
    if (!dir) return;
    try { await discard(this.ctx.cwd, dir); }
    catch (error) {
      this.ctx.ui.notify(safe(`Preserved @${name}'s workspace at ${join(dir, "workspace")}: ${String(error)}`), "warning");
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    for (const q of this.questions) this.dismiss(q);
    const tasks = [...this.running.values()];
    for (const { controller } of tasks) controller.abort();
    await Promise.allSettled([...this.removed.values(), ...tasks.map(task => task.done)]);
  }
}
