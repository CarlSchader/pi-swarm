/** In-process scripted responses; no API or network service. Loaded by the real Pi CLI. */
import {
  fauxAssistantMessage, fauxProvider, fauxThinking, fauxToolCall, getCurrentSystemPrompt, getCurrentTools,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function offline(pi: ExtensionAPI) {
  const faux = fauxProvider({ api: "offline", models: [{ id: "first", reasoning: true }, { id: "family/second" }] });
  pi.registerProvider(faux.provider);
  let request = "";
  pi.on("agent_before_settle", event => {
    if (request !== "continue" || faux.state.callCount !== 1) return;
    return {
      entries: [...event.entries, { type: "custom_message", customType: "check", content: "Finish", display: false }],
      continue: true,
    };
  });
  pi.on("before_agent_start", async (event, ctx) => {
    if (event.messageType !== "user") return;
    request = event.prompt.split("\n").at(-1) ?? "";
    if (request === "board") {
      faux.setResponses([
        fauxAssistantMessage([
          fauxThinking("PRIVATE REASONING"),
          fauxToolCall("read_board", { after: 4, limit: 3 }),
          fauxToolCall("status", {}),
          fauxToolCall("post_board", { text: "@coordinator @check ready 🐝\u2028ok", progress: "review" }),
        ], { stopReason: "toolUse" }),
        fauxAssistantMessage(fauxToolCall("swarm_wait", {}), { stopReason: "toolUse" }),
      ]);
    } else if (request === "continue") {
      faux.setResponses([fauxAssistantMessage("intermediate"), fauxAssistantMessage("final")]);
    } else if (request === "draft") {
      const edit = await ctx.ui.editor("Edit", "draft proposal");
      faux.setResponses([fauxAssistantMessage(edit ?? "cancelled")]);
    } else if (request === "questions") {
      const choice = await ctx.ui.select("Which?", ["A", "B"]);
      const text = await ctx.ui.input("Why?");
      const edit = await ctx.ui.editor("Details", "prefill");
      faux.setResponses([fauxAssistantMessage(JSON.stringify({ choice, text, edit }))]);
    } else if (request === "quota") {
      faux.setResponses([
        fauxAssistantMessage([], { stopReason: "error", errorMessage: "429 rate limit exceeded" }),
        fauxAssistantMessage("Unexpected retry"),
      ]);
    } else if (request === "approve" || request === "project gate") {
      faux.setResponses([
        fauxAssistantMessage(fauxToolCall("status", {}), { stopReason: "toolUse" }),
        ({ messages }) => fauxAssistantMessage(JSON.stringify(messages.at(-1))),
      ]);
    } else {
      faux.setResponses([({ messages }, options, _state, model) => fauxAssistantMessage(JSON.stringify({
        model: model.id, thinking: options?.reasoning, cwd: ctx.cwd, trusted: ctx.isProjectTrusted(),
        tools: getCurrentTools(messages).map(tool => tool.name).sort(),
        identity: getCurrentSystemPrompt(messages).includes(`You are @${process.env.PI_SWARM_MEMBER},`),
        appended: getCurrentSystemPrompt(messages).includes("extra CLI instructions"),
        requests: messages.filter(m => m.role === "user").map(m => JSON.stringify(m.content)),
      }))]);
    }
  });
  pi.on("tool_call", async (event, ctx) => {
    if (request === "approve" && event.toolName === "status") {
      const allowed = await ctx.ui.confirm("Allow status?", "Check \x1b[2Jrequest");
      if (!allowed) return { block: true, reason: "Blocked by permission gate" };
    }
  });
}
