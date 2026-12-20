import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type {
  ExtensionAPI, JsonAgentSessionEvent, RpcCommand, RpcExtensionUIRequest, RpcExtensionUIResponse, RpcResponse,
} from "@earendil-works/pi-coding-agent";
import { Value } from "typebox/value";
import { manageSchema, postSchema, readSchema, waitSchema } from "./schemas.ts";
import type { BoardTools, WaitSpec } from "./types.ts";
import { workspaceEnv } from "./workspace.ts";

export type UsageRecord = Parameters<ExtensionAPI["appendUsage"]>[0];
export type Dialog = Extract<RpcExtensionUIRequest, { method: "input" | "editor" | "select" | "confirm" }>;
type RecordFromPi = JsonAgentSessionEvent | RpcResponse | RpcExtensionUIRequest | { type: "extension_error"; error: string };

interface Invocation {
  name: string;
  model: string;
  cwd: string;
  isolated?: boolean;
  args: string[];
  policyTag: string;
  tools: string[];
  sessionId: string;
  prompt: string;
  signal: AbortSignal;
  board: BoardTools;
  message: (message: AgentMessage) => void;
  usage: (record: UsageRecord) => void;
  dialog: (request: Dialog, send: (response: RpcExtensionUIResponse) => void) => void;
}

export function visibleText(message: Extract<AgentMessage, { role: "assistant" | "user" | "toolResult" }>) {
  if (typeof message.content === "string") return message.content;
  return message.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n");
}

// Revalidate at the process boundary: a Pi extension can mutate tool input
// after Pi's schema check. Authority comes only from the bound BoardTools.
async function exchange(board: BoardTools, data: string | undefined, requestWait: (spec: WaitSpec) => void) {
  try {
    const { method, ...args } = JSON.parse(data ?? "");
    let text: string;
    if (method === "post" && Value.Check(postSchema, args)) {
      text = board.post(args.text, args.progress, args.channel);
    } else if (method === "read" && Value.Check(readSchema, args)) {
      if (board.query) text = board.query(args);
      else if (args.seqs || args.channel !== undefined || args.status) throw new Error("Board queries unavailable");
      else text = board.read(args.since ?? args.after, args.limit);
    } else if (method === "status" && !Object.keys(args).length) {
      text = board.status();
    } else if (method === "wait" && Value.Check(waitSchema, args)) {
      if (args.since !== undefined && !Number.isSafeInteger(args.since)) throw new Error("Invalid wait post number");
      if (!board.wait && (args.since !== undefined || args.mentions_only === false)) throw new Error("Custom waits unavailable");
      requestWait(args);
      text = "Wait requested at the end of this turn.";
    } else if (method === "manage" && Value.Check(manageSchema, args)) {
      if (!board.manage) throw new Error("Worker management unavailable");
      if (args.action === "title" || args.action === "finish") throw new Error("Coordinator-only action");
      text = await board.manage(args);
    } else throw new Error("Invalid swarm board request");
    return JSON.stringify({ text });
  } catch (error) {
    return JSON.stringify({ error: error instanceof Error ? error.message : String(error) });
  }
}

// One RPC process per wake, one recorded Pi session per member. RpcClient only
// exposes session events, not the extension UI response channel we need here.
export function runPi(run: Invocation): Promise<string | undefined> {
  const { name, signal, sessionId, model } = run;
  signal.throwIfAborted();
  const bridge = `swarm:${randomUUID()}`;
  const grouped = process.platform !== "win32";
  const child = spawn(process.env.PI_SWARM_PI || "pi", run.args, {
    cwd: run.cwd, shell: false, stdio: "pipe", detached: grouped,
    env: {
      ...(run.isolated ? workspaceEnv() : process.env), PWD: run.cwd,
      PI_SWARM_MEMBER: name, PI_SWARM_BRIDGE: bridge, PI_SWARM_TOOLS: run.tools.join(","),
    },
  });
  return new Promise((resolve, reject) => {
    let ready = false;
    let prompted = false;
    let stopping = false;
    let failure: Error | undefined;
    let last: AssistantMessage | undefined;
    let pendingWait: WaitSpec | undefined;
    let stderr = "";
    let partial = "";
    let timer = setTimeout(() => stop(new Error("Pi worker startup timed out")), 60_000);
    let drain: NodeJS.Timeout | undefined;

    function killTree(signal: NodeJS.Signals) {
      if (!child.pid) return;
      if (grouped) {
        try { process.kill(-child.pid, signal); }
        catch { /* the process group may already be gone */ }
      } else if (child.exitCode === null && child.signalCode === null) child.kill(signal);
    }

    function send(command: RpcCommand | RpcExtensionUIResponse) {
      if (!stopping && child.stdin.writable) child.stdin.write(`${JSON.stringify(command)}\n`);
    }

    function stop(error?: Error) {
      if (stopping) return;
      clearTimeout(timer);
      failure = error;
      if (error && prompted) send({ type: "abort" });
      stopping = true;
      child.stdin.end();
      if (!drain) timer = setTimeout(() => {
        killTree("SIGTERM");
        timer = setTimeout(() => killTree("SIGKILL"), 2_000);
      }, 1_000);
    }
    const abort = () => stop(new Error("Swarm worker aborted"));
    signal.addEventListener("abort", abort, { once: true });

    function handle(event: RecordFromPi) {
      switch (event.type) {
        case "response":
          if (!event.success) return stop(new Error(event.error));
          if (event.command === "get_state" && !prompted) {
            const selected = event.data.model;
            if (!ready) return stop(new Error("Pi did not load the swarm member extension"));
            if (event.data.sessionId !== sessionId || !selected || `${selected.provider}/${selected.id}` !== model) {
              return stop(new Error(`Pi did not select the requested session and model (${model})`));
            }
            clearTimeout(timer);
            prompted = true;
            send({ type: "prompt", message: run.prompt });
          } else if (event.command === "prompt" && event.data.disposition !== "started") {
            stop(new Error(`Pi worker prompt was ${event.data.disposition} instead of starting a run`));
          }
          break;
        case "extension_ui_request":
          if (event.method === "setStatus" && event.statusKey === bridge) {
            if (event.statusText !== run.policyTag) return stop(new Error("Worker launcher changed trust or extension flags"));
            ready = true;
          } else if (event.method === "input" && event.title === bridge) {
            if (!prompted) return stop(new Error("Unexpected startup board request"));
            void exchange(run.board, event.placeholder, spec => { pendingWait = spec; }).then(value => {
              if (!signal.aborted && !stopping && !drain) send({ type: "extension_ui_response", id: event.id, value });
            }).catch(stop);
          } else if ("title" in event && event.method !== "setTitle") {
            // Pi only starts reading stdin after session_start has returned.
            if (!prompted) return stop(new Error("Pi cannot answer extension dialogs during RPC startup"));
            run.dialog(event, send);
          }
          break;
        case "extension_error": return stop(new Error(`Pi extension error: ${event.error}`));
        case "turn_start":
          // A failed sibling tool or an extension continuation can override
          // terminate. A wait from that batch must not suppress a later reply.
          pendingWait = undefined;
          break;
        case "message_end": {
          const m = event.message;
          if (m.role === "assistant") last = m;
          if ((m.role === "assistant" || m.role === "toolResult") && m.usage) {
            const source = m.role === "assistant" ? m : last;
            if (source) run.usage({ kind: "swarm", note: name, provider: source.provider, model: source.model, usage: m.usage });
          }
          run.message(m);
          break;
        }
        case "compaction_end": {
          if (event.errorMessage) return stop(new Error(event.errorMessage));
          const usage = event.result?.usage;
          if (usage) {
            const [provider, ...id] = model.split("/");
            run.usage({ kind: "swarm", note: name, provider, model: id.join("/"), usage });
          }
          break;
        }
        case "summarization_retry_scheduled":
        case "auto_retry_start": return stop(new Error(event.errorMessage || "Pi attempted an automatic retry"));
        case "agent_settled":
          if (!prompted || !last) return stop(new Error("Pi settled without an assistant response"));
          if (last.stopReason === "error" || last.stopReason === "aborted" || event.aborted) {
            return stop(new Error(last.errorMessage || (event.aborted ? "Pi worker aborted" : "Pi worker failed")));
          }
          if (last.stopReason === "length") return stop(new Error("Pi worker hit the output token limit"));
          if (pendingWait) run.board.wait?.(pendingWait);
          stop();
      }
    }

    child.on("error", stop);
    child.stdin.on("error", stop);
    child.stdout.on("error", stop);
    child.stderr.on("error", stop);
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr = (stderr + chunk).slice(-4096); });
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      // Split only on LF (not U+2028/U+2029), preserving split UTF-8 characters.
      const lines = chunk.split("\n");
      lines[0] = partial + lines[0];
      partial = lines.pop()!;
      for (const line of lines) {
        if (stopping) break;
        if (!line.trim()) continue;
        try { handle(JSON.parse(line)); }
        catch (error) { stop(error instanceof Error ? error : new Error(String(error))); }
      }
    });
    child.once("exit", () => {
      // close waits for *all* inherited pipe writers, including helpers that
      // outlive Pi. Let buffered JSON drain, then close even detached pipes.
      clearTimeout(timer);
      killTree("SIGTERM");
      drain = setTimeout(() => {
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
      }, 250);
    });
    child.once("close", (code, termination) => {
      clearTimeout(timer);
      clearTimeout(drain);
      if (drain) killTree("SIGKILL");
      signal.removeEventListener("abort", abort);
      if (failure) reject(failure);
      else if (!stopping || code !== 0) reject(new Error(`Pi worker exited (${termination ?? code}): ${stderr.trim()}`));
      else resolve(last ? visibleText(last).trim() || undefined : undefined);
    });
    send({ type: "get_state" });
  });
}
