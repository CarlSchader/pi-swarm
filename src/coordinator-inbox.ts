import type { AgentBeforeSettleEvent, ExtensionAPI, ExtensionCommandContext, TurnEndEvent } from "@earendil-works/pi-coding-agent";
import type { State } from "./types.ts";

/** Pi's steering queue cannot remove just our messages on abort. Own them until a runnable boundary. */
export function coordinatorInbox(pi: ExtensionAPI, ctx: ExtensionCommandContext, state: State) {
  const pages: string[] = [];
  let moreAfter: number | undefined;
  let closed = false;
  let settling: Promise<void> | undefined;

  function take() {
    let content = pages.join("\n");
    pages.length = 0;
    if (moreAfter !== undefined) {
      content += `\nMore reports arrived. Catch up with read_board(after: ${moreAfter}).`;
      moreAfter = undefined;
    }
    return { customType: "pi-swarm.wake", content, display: false, details: { id: state.id } };
  }

  function flush(event: TurnEndEvent | AgentBeforeSettleEvent) {
    if (!pages.length || closed || state.done || ctx.signal?.aborted || event.outcome !== "completed") return;
    return { entries: [...event.entries, { type: "custom_message" as const, ...take() }], continue: true };
  }

  // isIdle() also returns true *during* agent_settled. Observe the entire run without
  // blocking its handlers, so a late arrival can't become an uncancellable deferred action.
  function settled(): Promise<void> {
    return settling ??= ctx.waitForIdle().then(() => {
      settling = undefined;
      deliverIfIdle();
    });
  }

  function deliverIfIdle() {
    if (closed || state.done || !pages.length || settling) return;
    if (!ctx.isIdle()) {
      void settled();
      return;
    }
    pi.sendMessage(take(), { triggerTurn: true });
  }

  const offTurn = pi.on("turn_end", flush);
  const offSettle = pi.on("agent_before_settle", flush);
  return {
    settled,
    push(text: string) {
      if (closed || state.done || ctx.signal?.aborted) return;
      // Engine pages are bounded at 10 KiB each. Overflow stays on the public board.
      if (pages.length < 4) pages.push(text);
      else moreAfter ??= (state.pendingPosts?.coordinator?.[0] ?? 1) - 1;
      deliverIfIdle();
    },
    close() {
      if (closed) return;
      closed = true;
      pages.length = 0;
      offTurn();
      offSettle();
    },
  };
}
