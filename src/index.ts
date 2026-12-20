import { lstatSync, writeSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { coordinatorInbox } from "./coordinator-inbox.ts";
import { type Coordinator, instructions, modelId, plain, registerCoordinatorTools, requireModel, setSwarmTools } from "./coordinator-tools.ts";
import { Swarm } from "./engine.ts";
import { journal, restoreBoard } from "./swarm-history.ts";
import type { Hooks, State } from "./types.ts";
import { SwarmUI } from "./ui.ts";
import { capturePolicy, Workers } from "./workers.ts";

const help = "/swarm <task> starts a team in this chat (Preview & Quota Heavy). Each worker uses your quota. " +
  "/swarm board (Alt+S) · /swarm agents · /swarm answer (Alt+J) · /swarm stop · @name message privately";
const headlessHelp = "/swarm <task> runs a team of named agents (Preview & Quota Heavy). Each worker uses your quota.";
const core = new Set(["read", "edit", "write", "bash", "powershell", "find", "grep", "ls"]);

type Pool = Pick<Workers, "run" | "transcript" | "pending" | "answer" | "remove" | "dispose">;
type View = Pick<SwarmUI, "open" | "update" | "dismiss" | "dispose">;
interface Runtime {
  capturePolicy: typeof capturePolicy;
  Workers: new (...args: ConstructorParameters<typeof Workers>) => Pool;
  SwarmUI: new (...args: ConstructorParameters<typeof SwarmUI>) => View;
}
interface Live extends Coordinator {
  inbox: ReturnType<typeof coordinatorInbox>;
  workers: Pool;
  save: (state: State) => void;
  owesReply: boolean;
  answering: boolean;
  progress?: () => void;
}

function snapshot(state: State, view: "board" | "agents", pending: number) {
  const lines = [
    `Swarm: ${state.title}${state.done ? " (done)" : ""} · ${state.posts.length} posts`, state.goal,
    ...state.members.map(m => `@${m.name} (${m.role}) ${m.state} · ${m.model} ${m.error ?? m.progress ?? ""}`),
  ];
  if (pending) lines.push(`${pending} requests pending; /swarm answer`);
  if (view === "board") {
    for (const post of state.posts.slice(-10)) lines.push(`#${post.id} @${post.from}: ${post.text.slice(0, 1200)}`);
  }
  return plain(lines.join("\n")).slice(0, 20_000);
}

export default function swarmExtension(pi: ExtensionAPI, runtime: Runtime = { capturePolicy, Workers, SwarmUI }) {
  if (process.env.PI_SWARM_MEMBER !== undefined) return;

  let policy: ReturnType<typeof capturePolicy> | Error = new Error("Worker policy unavailable before session start.");
  let active: Live | undefined;
  let board: State | undefined;
  let ui: View | undefined;

  function info(ctx: ExtensionContext, text: string) {
    if (ctx.hasUI) return ctx.ui.notify(text);
    if (ctx.mode === "json") return pi.appendEntry("pi-swarm.info", { text });
    // Pi prints the last assistant even if it predates this command. End a resumed
    // transcript with a local marker, never the board text, without triggering a turn.
    if (ctx.sessionManager.buildSessionProjection().messages.at(-1)?.role === "assistant") {
      pi.sendMessage({ customType: "pi-swarm.info", display: false, content: "[Local swarm command handled.]" },
        { triggerTurn: false });
    }
    writeSync(1, `${text}\n`); // Pi redirects console output to stderr in print mode.
  }

  async function answer(ctx: ExtensionContext) {
    const live = active;
    if (!live?.workers.pending()) return info(ctx, "No pending swarm requests.");
    if (live.answering) return;
    live.answering = true;
    try {
      await live.workers.answer();
    } finally {
      live.answering = false;
    }
  }

  function show(ctx: ExtensionContext, state: State | undefined, workers?: Pool) {
    ui?.dispose();
    ui = undefined;
    board = state;
    if (!state || ctx.mode !== "tui") return;
    ui = new runtime.SwarmUI(ctx, {
      state: () => state,
      transcript: (name: string) => workers?.transcript(name) ?? [],
      pending: () => active && active.workers === workers ? workers.pending() : 0,
      direct(name: string, text: string) {
        if (!active || active.workers !== workers) throw new Error("This swarm is no longer active.");
        active.swarm.direct(name, text);
      },
      answer: async () => {
        if (active && active.workers === workers) await answer(ctx);
      },
    });
    ui.update();
  }

  async function open(ctx: ExtensionContext, view: "board" | "agents" = "board") {
    if (!board) return info(ctx, "No swarm on this branch. " + (ctx.hasUI ? help : headlessHelp));
    if (ui) await ui.open(view);
    else info(ctx, snapshot(board, view, active?.workers.pending() ?? 0));
  }

  // Revoke callbacks and tools synchronously, before waiting for child processes to exit.
  async function disconnect() {
    const previous = active;
    active = undefined;
    previous?.inbox.close();
    previous?.progress?.();
    try {
      previous?.swarm.dispose();
      setSwarmTools(pi, false);
    } finally {
      await previous?.workers.dispose();
    }
  }

  async function stop(summary: string) {
    if (!active) return;
    try {
      if (!active.swarm.state.done) active.swarm.finish(summary);
    } finally {
      await disconnect();
    }
  }

  async function restore(ctx: ExtensionContext) {
    const cleanup = disconnect();
    const history = restoreBoard(ctx);
    show(ctx, history);
    if (ctx.hasUI && history && !history.done) {
      ctx.ui.notify("Restored a read-only swarm board. No workers restarted. Use /swarm <task> to start a new team.");
    }
    await cleanup;
  }

  function start(ctx: ExtensionCommandContext, task: string) {
    if (active) return ctx.ui.notify("A swarm is active. Steer it in chat or use /swarm stop first.", "warning");
    if (!ctx.isIdle()) return ctx.ui.notify("Wait for Pi to finish before starting a swarm.", "warning");
    if (policy instanceof Error) throw policy;
    const model = requireModel(ctx, ctx.model && modelId(ctx.model));
    const state = Swarm.initial(task, model);
    const tools = pi.getActiveTools().filter(name => core.has(name));
    const write = journal(pi);
    let pending = 0;
    const workers: Pool = new runtime.Workers(ctx, {
      id: state.id, tools, policy,
      usage(record: Parameters<ExtensionAPI["appendUsage"]>[0]) {
        if (active && active.workers === workers) pi.appendUsage(record);
      },
      changed() {
        if (!active || active.workers !== workers) return;
        ui?.update();
        if (ctx.mode === "rpc") {
          const count = workers.pending();
          if (count > pending) ctx.ui.notify(`${count} swarm requests pending. Use /swarm answer.`);
          pending = count;
        }
      },
    });
    function save(state: State) {
      if (active?.workers !== workers) return;
      active.progress?.();
      try {
        write(state);
      } catch (error) {
        ctx.ui.notify(plain(`Failed to save the swarm board: ${error}`), "error");
      }
      ui?.update();
    }
    const hooks: Hooks = {
      async run(member, prompt, signal, tools) {
        signal.throwIfAborted();
        if (active?.workers !== workers) throw new Error("Swarm stopped.");
        requireModel(ctx, member.model);
        return workers.run(member, prompt, signal, tools);
      },
      wake(text) {
        if (active?.workers === workers) active.inbox.push(text);
      },
      changed: save,
      notify(text) { if (active?.workers === workers) ctx.ui.notify(plain(text), "warning"); },
    };
    const swarm = new Swarm(state, hooks);
    active = {
      swarm, workers, save, inbox: coordinatorInbox(pi, ctx, state),
      owesReply: true, answering: false, headless: !ctx.hasUI,
      remove: name => workers.remove(name),
      async finish(summary) {
        // Stay attached through sibling calls and the final report. Pi refreshes prepareLoadout
        // before the next request, then agent_settled restores the user's normal tools.
        swarm.finish(summary);
        this.inbox.close();
      },
      wait() {
        if (this.headless || !this.owesReply) return;
        this.owesReply = false;
        throw new Error("Reply visibly to the user before waiting. Mention /swarm board for progress.");
      },
    };
    setSwarmTools(pi, true);
    show(ctx, swarm.state, workers);
    save(swarm.state);
    // A custom trigger marks Pi busy synchronously. /swarm stop can abort even during startup.
    pi.sendMessage({ customType: "pi-swarm.task", content: `/swarm ${task}`, display: true, details: { id: state.id } },
      { triggerTurn: true });
    return active;
  }

  // Print mode reads the last assistant message and tears down Pi as soon as the command returns.
  // Keep the command (not an agent event handler) alive across both parked and streaming turns.
  async function runHeadless(ctx: ExtensionCommandContext, live: Live) {
    let interrupted = false;
    const interrupt = () => {
      interrupted = true;
      ctx.abort();
      live.progress?.();
    };
    process.once("SIGINT", interrupt);
    try {
      for (;;) {
        await live.inbox.settled(); // includes steering, retries, and work deferred by agent_settled
        if (interrupted) throw new Error("Swarm interrupted.");
        if (active !== live) return;
        // A wake can start another turn between Pi resolving the idle promise and our continuation.
        if (!ctx.isIdle()) continue;
        const last = ctx.sessionManager.buildSessionProjection().messages.at(-1);
        if (last?.role === "assistant" && ["error", "aborted", "length"].includes(last.stopReason)) return;
        if (!live.swarm.state.members.some(m => m.role !== "coordinator" && m.state === "working")) {
          if (last?.role !== "assistant" || !last.content.some(c => c.type === "text" && c.text.trim())) {
            throw new Error("Swarm stopped without a final reply: no workers are running.");
          }
          return;
        }
        await new Promise<void>(resolve => { live.progress = resolve; });
        live.progress = undefined;
      }
    } finally {
      process.off("SIGINT", interrupt);
      if (active === live) await disconnect();
    }
  }

  pi.registerCommand("swarm", {
    description: "Start a team of named Pi agents (Preview & Quota Heavy), or open /swarm board",
    getArgumentCompletions(prefix) {
      const matches = ["board", "agents", "answer", "stop", "help"].filter(value => value.startsWith(prefix));
      return matches.length ? matches.map(value => ({ value, label: value })) : null;
    },
    async handler(args, ctx) {
      const task = args.trim();
      if (["", "help", "-h", "--help"].includes(task)) return info(ctx, ctx.hasUI ? help : headlessHelp);
      switch (task) {
        case "board": case "agents": return open(ctx, task);
        case "answer": return answer(ctx);
        case "cancel": case "stop":
          if (!active) return info(ctx, "No active swarm.");
          if (!ctx.isIdle()) ctx.abort();
          await stop("Stopped by the user.");
          return info(ctx, "Swarm stopped.");
        default:
          try {
            const live = start(ctx, task);
            if (live?.headless) await runHeadless(ctx, live);
          } catch (error) {
            if (active) await disconnect();
            if (!ctx.hasUI) {
              console.error(plain(String(error)));
              process.exitCode = 1;
            } else ctx.ui.notify(plain(String(error)), "error");
          }
      }
    },
  });
  pi.registerShortcut("alt+s", { description: "Open swarm board", handler: ctx => open(ctx) });
  pi.registerShortcut("alt+x", { description: "Dismiss swarm tray", handler: () => ui?.dismiss() });
  pi.registerShortcut("alt+j", { description: "Answer next swarm request", handler: answer });

  pi.on("session_start", async (_event, ctx) => {
    // Never infer startup trust from project files that may have changed since the session began.
    try {
      policy = runtime.capturePolicy(ctx);
    } catch (error) {
      policy = new Error(`Could not capture swarm worker policy: ${error}`);
    }
    // Command names are resolved after all factories have run. A duplicate would rename both to /agents:N.
    if (!pi.getCommands().some(c => /^agents(?::\d+)?$/.test(c.name))) {
      pi.registerCommand("agents", { description: "List swarm members", handler: (_args, ctx) => open(ctx, "agents") });
    }
    await restore(ctx);
  });
  // A branch summary can take minutes. Stop before it starts so a late mention cannot race navigation.
  pi.on("session_before_tree", () => stop("Stopped for branch navigation."));
  pi.on("session_tree", (_event, ctx) => restore(ctx));
  pi.on("session_shutdown", async () => {
    const cleanup = disconnect();
    ui?.dispose();
    ui = undefined;
    board = undefined;
    await cleanup;
  });

  pi.on("input", (event, ctx) => {
    if (!active || !board || event.source === "extension") return;
    // Once a member is addressed, a failed or ambiguous delivery must never fall through to Pi.
    const match = /^@([\w-]+)\s+(.*)$/s.exec(event.text);
    if (!match) return;
    const [, name, text] = match;
    const worker = board.members.find(m => m.name === name && (m.role === "worker" || m.role === "verifier"));
    if (!worker) return;
    if (worker.state === "killed") {
      ctx.ui.notify(`@${name} was killed. Private message not sent.`, "warning");
      return { action: "handled" };
    }
    try {
      if (lstatSync(join(ctx.cwd, name), { throwIfNoEntry: false })) {
        ctx.ui.notify(`@${name} matches a local path. Nothing sent. Use /swarm board to message @${name}, or @./${name} for the file.`, "warning");
        return { action: "handled" };
      }
      if (event.images?.length) throw new Error("Private swarm messages support text only. Nothing was sent.");
      active.swarm.direct(name, text);
      ctx.ui.notify(`Sent privately to @${name}.`);
    } catch (error) {
      ctx.ui.notify(plain(String(error)), "error");
    }
    return { action: "handled" };
  });
  pi.on("before_agent_start", event => {
    if (!active) return;
    const options = event.systemPromptOptions;
    const guidance = instructions(active.headless);
    options.sections.pi_swarm = guidance;
    if (options.forceSystemPrompt !== undefined) options.forceSystemPrompt += `\n\n${guidance}`;
  });
  pi.on("agent_start", () => {
    void active?.inbox.settled();
    active?.swarm.coordinator(true);
  });
  pi.on("agent_settled", async event => {
    if (active?.swarm.state.done) await disconnect();
    else if (event.aborted) await stop("Swarm cancelled.");
    else active?.swarm.coordinator(false);
  });
  pi.on("cache_warming_decision", () => active ? { action: "stop" } : undefined);
  pi.on("model_select", ({ model }) => {
    if (!active || !board) return;
    const coordinator = board.members.find(m => m.role === "coordinator");
    if (coordinator) coordinator.model = modelId(model);
    active.save(board);
  });
  pi.on("message_end", ({ message }) => {
    if (!active) return;
    if (message.role === "user") active.owesReply = true;
    if (message.role === "assistant" && message.content.some(c => c.type === "text" && c.text.trim())) {
      active.owesReply = false;
    }
  });

  registerCoordinatorTools(pi, () => active);
}
