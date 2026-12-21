import { lstatSync, writeSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { coordinatorInbox } from "./coordinator-inbox.ts";
import { type Coordinator, control, instructions, modelId, plain, registerCoordinatorTools, requireModel, setSwarmTools } from "./coordinator-tools.ts";
import { Swarm } from "./engine.ts";
import { type Reconnect, remember, verifyResume } from "./resume.ts";
import { journal, restoreBoard } from "./swarm-history.ts";
import type { Hooks, State } from "./types.ts";
import { SwarmUI } from "./ui.ts";
import { capturePolicy, Workers } from "./workers.ts";

const help = "/swarm <task> starts or steers a team in this chat (Preview & Quota Heavy). Each worker uses your quota. " +
  "In the TUI, Esc interrupts only the coordinator turn; workers may continue. " +
  "After [done], chat continues with the same team until /swarm stop. In the original saved session, " +
  "use /swarm resume after disconnecting or /swarm recover after stopping. Neither restarts work. " +
  "/swarm board (Alt+S) · /swarm agents · /swarm answer (Alt+J) · @name message privately";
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

function working(state: State) {
  return state.members.some(m => m.role !== "coordinator" && m.state === "working");
}

function snapshot(state: State, view: "board" | "agents", pending: number) {
  const lines = [
    `Swarm: ${state.title}${state.stopped ? " (stopped)" : state.done ? " (done)" : ""} · ${state.posts.length} posts`, state.goal,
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
  let disposing: Promise<void> | undefined;
  let board: State | undefined;
  let ui: View | undefined;

  // Pi prints the last assistant even on a failed command. End a resumed
  // transcript with a local marker, never the board text, without triggering a turn.
  function markPrintCommand(ctx: ExtensionContext) {
    if (ctx.mode === "print" && ctx.sessionManager.buildSessionProjection().messages.at(-1)?.role === "assistant") {
      pi.sendMessage({ customType: "pi-swarm.info", display: false, content: "[Local swarm command handled.]" },
        { triggerTurn: false });
    }
  }

  function info(ctx: ExtensionContext, text: string) {
    if (ctx.hasUI) return ctx.ui.notify(text);
    if (ctx.mode === "json") return pi.appendEntry("pi-swarm.info", { text });
    markPrintCommand(ctx);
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
      connected: () => !!active && active.workers === workers && !state.stopped,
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
      // RPC can issue another command while the old pool still owns the recordings.
      if (previous) disposing = previous.workers.dispose().finally(() => { disposing = undefined; });
      await disposing;
    }
  }

  async function stop(summary: string) {
    if (!active) return;
    try {
      active.swarm.stop(summary);
    } finally {
      await disconnect();
    }
  }

  async function restore(ctx: ExtensionContext) {
    const cleanup = disconnect();
    const history = restoreBoard(ctx);
    show(ctx, history);
    if (ctx.hasUI && history) {
      const action = history.stopped ? "recover" : "resume";
      ctx.ui.notify(`Restored a read-only swarm board. No workers restarted. Use /swarm ${action} in the original trusted session, or /swarm <task> for a new team.`);
    }
    await cleanup;
  }

  function verifiedBoard(ctx: ExtensionContext, action: Reconnect) {
    if (!board) throw new Error("No saved swarm on this branch. Use /swarm <task> to start one.");
    // Verify and record the same copy, leaving the passive view untouched if activation fails.
    const state = structuredClone(board);
    return { state, stageRecovery: verifyResume(ctx, state, action) };
  }

  // Revoke resume without connecting, touching any worker directory, or aborting ordinary Pi.
  function stopSaved(ctx: ExtensionContext) {
    const { state } = verifiedBoard(ctx, "resume");
    const append = journal(pi, state);
    state.stopped = state.done = true;
    if (append(state)) remember(ctx, state);
    show(ctx, state);
  }

  function deliver(live: Live, userTask: boolean) {
    if (userTask || live.swarm.state.done) live.swarm.followUp();
    if (userTask) live.owesReply = true;
    if (!live.reportOnly) return;
    live.reportOnly = false;
    // Queued messages and agent_before_settle can reuse a report-only loadout.
    // Refresh visibility using Pi's current selection, not a saved tool list.
    pi.setActiveTools(pi.getActiveTools());
  }

  function connect(ctx: ExtensionCommandContext, request: Reconnect | { task: string }) {
    if (disposing) throw new Error("Wait for the previous swarm to finish disconnecting.");
    if (!ctx.isIdle()) throw new Error("Wait for Pi to finish before starting or reconnecting a swarm.");
    const restoring = typeof request === "string";
    if (policy instanceof Error) throw policy;
    const model = requireModel(ctx, ctx.model && modelId(ctx.model));
    const { state, stageRecovery } = restoring ? verifiedBoard(ctx, request) : { state: Swarm.initial(request.task, model) };
    const append = journal(pi, restoring ? state : undefined);
    function save(state: State) {
      if (active?.workers !== workers) return;
      active.progress?.();
      try {
        if (append(state)) remember(ctx, state);
      } catch (error) {
        ctx.ui.notify(plain(`Failed to save the swarm board or resume details: ${error}`), "error");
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
      async manage(actor, input) {
        if (active?.workers !== workers) throw new Error("Swarm stopped.");
        return control(active, actor, input, ctx);
      },
      wake(text) {
        if (active?.workers === workers) active.inbox.push(text);
      },
      changed(state) {
        // Any worker post can reopen the board. Only delivery reopens the coordinator.
        if (state.done) live.reportOnly = true;
        save(state);
      },
      notify(text) { if (active?.workers === workers) ctx.ui.notify(plain(text), "warning"); },
    };
    // Validate the entire roster and delivery queues before creating any worker resources.
    const swarm = new Swarm(state, hooks);
    if (request === "recover") swarm.recover();
    let pending = 0;
    const workers: Pool = new runtime.Workers(ctx, {
      id: state.id, tools: pi.getActiveTools().filter(name => core.has(name)), policy,
      usage(record: Parameters<ExtensionAPI["appendUsage"]>[0]) {
        if (active && active.workers === workers) pi.appendUsage?.(record);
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
    // Keep the user's actual Pi selection; a journal entry cannot switch providers.
    state.members.find(m => m.role === "coordinator")!.model = model;
    const live: Live = {
      swarm, workers, save, reportOnly: state.done,
      inbox: coordinatorInbox(pi, ctx, state, userTask => deliver(live, userTask)),
      owesReply: false, answering: false, headless: !ctx.hasUI,
      remove: name => workers.remove(name),
      wait() {
        if (this.headless || !this.owesReply) return;
        this.owesReply = false;
        throw new Error("Reply visibly to the user before waiting. Mention /swarm board for progress.");
      },
    };
    active = live;
    setSwarmTools(pi, true);
    if (request === "recover") {
      try {
        if (!stageRecovery || !append(state, stageRecovery)) throw new Error("Missing recovery checkpoint.");
        verifyResume(ctx, state); // Finalize the same transition a reload would verify.
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(`Could not save swarm recovery: ${reason}\nReload and use /swarm recover if stopped, otherwise /swarm resume.`);
      }
    }
    show(ctx, state, workers);
    if (request !== "recover") save(state);
    // A custom trigger marks Pi busy synchronously. Reconnecting never starts a turn.
    if (!restoring) live.inbox.task(request.task);
    return live;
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
        if (!working(live.swarm.state)) {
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
      const matches = ["board", "agents", "answer", "resume", "recover", "stop", "help"].filter(value => value.startsWith(prefix));
      return matches.length ? matches.map(value => ({ value, label: value })) : null;
    },
    async handler(args, ctx) {
      const task = args.trim();
      if (["", "help", "-h", "--help"].includes(task)) return info(ctx, ctx.hasUI ? help : headlessHelp);
      if (/^join(?:\s|$)/i.test(task)) return info(ctx, "Remote swarm join is not supported. This extension is local only.");
      if (task === "board" || task === "agents") return open(ctx, task);
      if (task === "answer") return answer(ctx);
      if (/^recover\b/i.test(task) && task !== "recover") return info(ctx, "Usage: /swarm recover (no arguments).");
      const previous = active;
      try {
        if (task === "cancel" || task === "stop") {
          if (active) {
            if (!ctx.isIdle()) ctx.abort();
            await stop("Stopped by the user.");
          } else if (board && !board.stopped && ctx.isProjectTrusted?.()) stopSaved(ctx);
          else return info(ctx, "No active swarm.");
          return info(ctx, "Swarm stopped.");
        }
        if (task === "resume" || task === "recover") {
          if (ctx.mode !== "tui" && ctx.mode !== "rpc") return info(ctx, `Use /swarm ${task} in interactive or RPC mode.`);
          if (active) return info(ctx, "Already connected. Steer in chat or use /swarm stop.");
          connect(ctx, task);
          if (task === "recover") return info(ctx, "Swarm recovered. Cancelled work was not restarted. Send fresh instructions in chat or by DM.");
          return info(ctx, "Swarm reconnected. No workers restarted. Steer in chat or use /swarm stop.");
        }
        if (active) return active.inbox.task(task);
        const live = connect(ctx, { task });
        if (live.headless) await runHeadless(ctx, live);
      } catch (error) {
        if (!previous && active) await disconnect();
        if (!ctx.hasUI) {
          console.error(plain(String(error)));
          process.exitCode = 1;
          markPrintCommand(ctx);
        } else ctx.ui.notify(plain(error instanceof Error ? error.message : String(error)), "error");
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
    if (!board || event.source === "extension") return;
    // Even a passive or stopped board must not leak a would-be DM to ordinary Pi.
    const match = /^\s*@([\w-]+)\s+(.*)$/s.exec(event.text);
    if (!match) return;
    const [, name, text] = match;
    const worker = board.members.find(m => m.name.toLowerCase() === name.toLowerCase() && (m.role === "worker" || m.role === "verifier"));
    if (!worker) return;
    if (!active) {
      const reason = board.stopped ? "This swarm was stopped. Use /swarm recover in the original session first."
        : "Use /swarm resume in the original session first.";
      const warning = `Private message to @${name} not sent. ${reason}`;
      if (ctx.hasUI) ctx.ui.notify(warning, "warning");
      else info(ctx, warning);
      return { action: "handled" };
    }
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
      active.swarm.direct(worker.name, text);
      ctx.ui.notify(`Sent privately to @${worker.name}.`);
    } catch (error) {
      ctx.ui.notify(plain(String(error)), "error");
    }
    return { action: "handled" };
  });
  pi.on("before_agent_start", event => {
    if (!active) return;
    if (event.messageType === "user" && active.reportOnly) deliver(active, true);
    const options = event.systemPromptOptions;
    const guidance = instructions(active.headless);
    options.sections.pi_swarm = guidance;
    if (options.forceSystemPrompt !== undefined) options.forceSystemPrompt += `\n\n${guidance}`;
  });
  pi.on("agent_start", () => {
    void active?.inbox.settled();
    active?.swarm.coordinator(true);
  });
  pi.on("agent_settled", async (event, ctx) => {
    if (!active) return;
    if (event.aborted) {
      if (ctx.mode !== "tui") return stop("Swarm cancelled.");
      active.owesReply = false;
      active.inbox.interrupt();
      active.swarm.interruptCoordinator();
      return ctx.ui.notify("Coordinator turn interrupted. Swarm still connected; workers may continue. Use /swarm stop to end it.");
    }
    active.swarm.coordinator(false);
    const { state } = active.swarm;
    if (active.headless && state.done && !working(state) && !active.inbox.pending()) await disconnect();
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
    // Includes Pi steering and follow-ups delivered without another before_agent_start.
    if (message.role === "user") deliver(active, true);
    if (message.role === "assistant" && message.content.some(c => c.type === "text" && c.text.trim())) {
      active.owesReply = false;
    }
  });

  registerCoordinatorTools(pi, () => active);
}
