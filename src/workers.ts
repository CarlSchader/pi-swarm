import { closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  CONFIG_DIR_NAME, getAgentDir, hasTrustRequiringProjectResources, parseArgs, SessionManager,
  type ExtensionContext, type RpcExtensionUIResponse,
} from "@earendil-works/pi-coding-agent";
import { boardTools } from "./member.ts";
import type { BoardTools, Member } from "./types.ts";
import { runPi, visibleText, type Dialog, type UsageRecord } from "./worker-rpc.ts";
import { discard, isolate } from "./workspace.ts";

interface Options {
  id: string;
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

function directory(id: string, name: string, create = false) {
  if (typeof name !== "string" || !validName.test(name)) throw new Error("Invalid swarm member name");
  const agent = resolve(getAgentDir());
  if (create) mkdirSync(agent, { recursive: true, mode: 0o700 });
  if (!lstatSync(agent, { throwIfNoEntry: false })) return;
  let dir = realpathSync(agent);
  for (const part of ["swarm", id, name]) {
    dir = join(dir, part);
    if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = lstatSync(dir, { throwIfNoEntry: false });
    if (!stat) return;
    if (!stat.isDirectory()) throw new Error(`Unsafe swarm directory: ${dir}`);
  }
  return dir;
}

function sessionFile(dir: string) {
  const files = readdirSync(dir).filter(file => file.endsWith(".jsonl"));
  if (!files.length) return;
  const file = join(dir, files[0]);
  const stat = lstatSync(file);
  if (files.length !== 1 || !stat.isFile() || stat.nlink !== 1) throw new Error(`Invalid worker recording: ${dir}`);
  return file;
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

function resourceFlags() {
  // Keep CLI-only permission extensions as well as Pi's normal discovery.
  const parent = parseArgs(process.argv.slice(2));
  const args = ["--no-mcp", "--agent-dir", resolve(getAgentDir())];
  if (parent.noExtensions) args.push("--no-extensions");
  if (parent.noContextFiles) args.push("--no-context-files");
  if (parent.noSkills) args.push("--no-skills");
  for (const path of parent.extensions ?? []) {
    args.push("-e", /^(?:builtin:|npm:|git:|https?:|~\/)/.test(path) ? path : resolve(path));
  }
  return [...args, "-e", memberExtension];
}

export class Workers {
  private readonly ctx: ExtensionContext;
  private readonly options: Options;
  private readonly trusted: boolean;
  private readonly running = new Map<string, { controller: AbortController; done: Promise<string | undefined> }>();
  private readonly removed = new Map<string, Promise<void>>();
  private readonly logs = new Map<string, string[]>();
  private readonly questions = new Set<Question>();
  private answering = false;
  private disposed = false;

  constructor(ctx: ExtensionContext, options: Options) {
    if (typeof options.id !== "string" || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(options.id)) {
      throw new Error("Invalid swarm ID");
    }
    this.ctx = ctx;
    this.options = { ...options, tools: [...options.tools] };
    // Pi also reports a folder with no project resources as trusted. Do not
    // automatically approve resources added later by a worker in that case.
    this.trusted = hasTrustRequiringProjectResources(ctx.cwd) && ctx.isProjectTrusted();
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
    signal.throwIfAborted();
    const { name, role, model, readOnly, isolated, forkFrom } = member;
    if ((role !== "worker" && role !== "verifier") || typeof name !== "string" || !validName.test(name) ||
        (forkFrom !== undefined && (typeof forkFrom !== "string" || !validName.test(forkFrom) || forkFrom === name))) {
      throw new Error("Invalid worker");
    }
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
    const id = this.options.id;
    const sessionId = `${id}-${name}-worker`;
    const dir = directory(id, name, true)!;
    const file = sessionFile(dir);
    const args = [
      "--mode", "rpc", "--session-dir", dir, "--session-id", sessionId,
      "--provider", provider, "--model", modelId, "--tools", tools.join(","),
      this.trusted && this.ctx.isProjectTrusted() ? "--approve" : "--no-approve", ...resourceFlags(),
    ];
    if (thinkingLevel) args.push("--thinking", thinkingLevel);
    let recording = file;
    if (forkFrom && !file) {
      const source = directory(id, forkFrom);
      recording = source && sessionFile(source);
      if (!recording) throw new Error(`No conversation recorded for @${forkFrom}`);
      args.push("--fork", recording);
    }
    const cwd = isolated ? await isolate(this.ctx.cwd, dir, signal) : this.ctx.cwd;
    signal.throwIfAborted();
    if (isolated && this.trusted) {
      // An ignored .pi directory may contain the project's permission gates.
      for (const path of ["settings.json", "extensions"]) {
        const resource = join(CONFIG_DIR_NAME, path);
        if (existsSync(join(this.ctx.cwd, resource)) && !existsSync(join(cwd, resource))) {
          throw new Error(`Isolation omitted trusted ${resource}; use the shared workspace to retain project hooks`);
        }
      }
    }
    if (file && SessionManager.findById(cwd, sessionId, dir) !== file) throw new Error("Worker session does not match this workspace");
    if (!this.logs.has(name)) this.logs.set(name, recording ? history(recording) : []);
    const assignment = [
      `Swarm delivery to @${name} (${role}). Public brief from @coordinator: ${JSON.stringify(member.brief)}`,
      role === "verifier" && "Independently inspect diffs and check tests; send actionable findings to the author and @coordinator.",
      forkFrom && `Your earlier history is forked from @${forkFrom}. You are now @${name}; use status for the current roster.`,
      readOnly && "Read-only assignment: do not modify files or execute commands.",
      isolated && `Independent working copy: ${cwd}. Keep edits here. Report the path and how to integrate changes; coordinate landing before removal.`,
      prompt,
    ].filter(Boolean).join("\n");
    return runPi({
      name, cwd, isolated, args, tools, signal, board, sessionId, model, prompt: assignment, usage: this.options.usage,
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
    question.controller.abort();
    if (!this.disposed) this.options.changed();
  }

  async answer(): Promise<void> {
    const q = this.questions.values().next().value;
    if (!q || this.answering || this.disposed) return;
    this.answering = true;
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
        } else if (request.method === "editor") value = await ui.editor(title, safe(request.prefill ?? ""));
        else value = await ui.input(title, safe(request.placeholder ?? ""), { signal });
        if (value !== undefined) reply = { ...base, value };
      }
    } catch (error) {
      if (!signal.aborted) ui.notify(`Could not answer @${name}: ${safe(String(error))}`, "error");
    } finally {
      if (!signal.aborted) q.send(reply);
      this.dismiss(q);
      this.answering = false;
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
