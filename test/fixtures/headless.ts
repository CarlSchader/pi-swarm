import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Exercise a real worker permission dialog and a coordinator turn queued during settlement. */
export default function fixture(pi: ExtensionAPI) {
  if (process.env.PI_SWARM_MEMBER) {
    pi.on("tool_call", async (event, ctx) => {
      if (event.toolName === "read" && !await ctx.ui.confirm("Allow read?", "Read the fixture file?")) {
        return { block: true, reason: "Fixture permission denied" };
      }
    });
    return;
  }
  pi.on("tool_call", event => {
    if (event.toolName === "bash") return { block: true, reason: "Fixture shell denied" };
  });
  pi.on("agent_end", ({ messages }) => {
    const last = messages.at(-1);
    if (last?.role === "assistant" && last.content.some(c => c.type === "text" && c.text === "First report")) {
      pi.setActiveTools(pi.getActiveTools().filter(name => name !== "read"));
      pi.sendUserMessage("/swarm Check again", { expandPromptTemplates: true });
    }
  });
  let queued = false;
  pi.on("agent_settled", (_event, ctx) => {
    const last = ctx.sessionManager.buildSessionProjection().messages.at(-1);
    if (!queued && last?.role === "assistant" && last.content.some(c => c.type === "text" && c.text === "Draft report")) {
      queued = true;
      pi.sendMessage({ customType: "fixture", content: "One more check", display: false }, { triggerTurn: true });
    }
  });
}
