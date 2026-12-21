import { setImmediate } from "node:timers/promises";
import type { AgentBeforeSettleEvent, ExtensionAPI, ExtensionCommandContext, TurnEndEvent } from "@earendil-works/pi-coding-agent";
import type { State } from "./types.ts";

/** Pi's steering queue cannot remove just our messages on abort. Own them until a runnable boundary. */
export function coordinatorInbox(pi: ExtensionAPI, ctx: ExtensionCommandContext, state: State, onDelivery: (task: boolean) => void) {
  const pages: string[] = [];
  let task: string | undefined;
  let moreAfter: number | undefined;
  let closed = false;
  let settling: Promise<void> | undefined;
  let interrupted = false;

  function pending() {
    return !closed && !state.stopped && (task !== undefined || pages.length > 0);
  }

  function reports() {
    let content = pages.join("\n");
    pages.length = 0;
    if (moreAfter !== undefined) {
      content += `\nMore reports arrived. Catch up with read_board(after: ${moreAfter}).`;
      moreAfter = undefined;
    }
    return { customType: "pi-swarm.wake", content, display: false, details: { id: state.id } };
  }

  function take() {
    // A finish may have raced a worker report or a user follow-up. Reopen at
    // delivery, not when the run happens to start, retry or settle.
    onDelivery(task !== undefined);
    const messages = pages.length ? [reports()] : [];
    if (task !== undefined) {
      messages.push({ customType: "pi-swarm.task", content: `/swarm ${task}`, display: true, details: { id: state.id } });
      task = undefined;
    }
    return messages;
  }

  function flush(event: TurnEndEvent | AgentBeforeSettleEvent) {
    if (!pending() || ctx.signal?.aborted || event.outcome !== "completed") return;
    const entries = take().map(message => ({ type: "custom_message" as const, ...message }));
    return { entries: [...event.entries, ...entries], continue: true };
  }

  // isIdle() also returns true *during* agent_settled. Observe the entire run without
  // blocking its handlers, so a late arrival can't become an uncancellable deferred action.
  function settled(): Promise<void> {
    return settling ??= ctx.waitForIdle().then(async () => {
      // TUI /tree awaits abort() before it can reach session_before_tree and close us.
      // Keep arrivals queued through that continuation, then recheck both pending and idle.
      if (interrupted) {
        interrupted = false;
        await setImmediate();
      }
      settling = undefined;
      deliverIfIdle();
    });
  }

  function deliverIfIdle() {
    if (!pending() || settling) return;
    if (!ctx.isIdle()) {
      void settled();
      return;
    }
    const messages = take();
    for (const [i, message] of messages.entries()) pi.sendMessage(message, { triggerTurn: i === messages.length - 1 });
  }

  const offTurn = pi.on("turn_end", flush);
  const offSettle = pi.on("agent_before_settle", flush);
  return {
    settled, pending,
    interrupt() {
      interrupted = true;
      void settled();
    },
    task(text: string) {
      if (task !== undefined) throw new Error("A swarm follow-up is already queued. Steer in chat or wait for it to run.");
      task = text;
      deliverIfIdle();
    },
    push(text: string) {
      // The turn signal gates flush, not incoming mail. A hard stop closes the inbox before idle.
      if (closed || state.stopped) return;
      // Engine pages are bounded at 10 KiB each. Overflow stays on the public board.
      if (pages.length < 4) pages.push(text);
      else moreAfter ??= (state.pendingPosts?.coordinator?.[0] ?? 1) - 1;
      deliverIfIdle();
    },
    close() {
      if (closed) return;
      closed = true;
      task = undefined;
      pages.length = 0;
      offTurn();
      offSettle();
    },
  };
}
