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
    } else if (request === "report") {
      faux.setResponses([
        fauxAssistantMessage([
          fauxToolCall("post_message", { text: "@api [done] verified", progress: "checked", channel: "checks" }),
          fauxToolCall("swarm_wait", { since: 7, mentions_only: false }),
        ], { stopReason: "toolUse" }),
        fauxAssistantMessage("follow-up after failed report"),
      ]);
    } else if (request === "manage") {
      faux.setResponses([
        fauxAssistantMessage([
          fauxToolCall("read_board", { since: 2, limit: 5, seqs: [3, 5], status: true, channel: "checks" }),
          fauxToolCall("swarm", { action: "add", name: "review", n: 2, brief: "check", fork: "api", workspace: "branch", channels: ["checks"] }),
          fauxToolCall("swarm", { action: "channel", op: "subscribe", channel: "checks" }),
          fauxToolCall("swarm", { action: "kill", target: "peer" }),
          fauxToolCall("swarm", { action: "title", title: "forbidden" }),
          fauxToolCall("swarm", { action: "finish", summary: "forbidden" }),
        ], { stopReason: "toolUse" }),
        fauxAssistantMessage(fauxToolCall("swarm_wait", { mentions_only: true }), { stopReason: "toolUse" }),
      ]);
    } else if (request === "invalid") {
      faux.setResponses([
        fauxAssistantMessage([
          fauxToolCall("swarm", { action: "add", name: "spoof", brief: "check" }),
          fauxToolCall("post_message", { text: "spoof" }),
          fauxToolCall("read_board", {}),
          fauxToolCall("swarm_wait", {}),
        ], { stopReason: "toolUse" }),
        fauxAssistantMessage("invalid inputs rejected"),
      ]);
    } else if (request === "delegate") {
      faux.setResponses([
        fauxAssistantMessage(fauxToolCall("swarm", {
          action: "add", name: "helper", brief: "inspect", workspace: "inherit", readOnly: false,
        }), { stopReason: "toolUse" }),
        fauxAssistantMessage("delegated"),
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
    if (request === "invalid") {
      // Pi does not revalidate mutations made here. The parent must do so.
      if (event.toolName === "swarm") event.input.actor = "coordinator";
      if (event.toolName === "post_message") event.input.channel = ["checks"];
      if (event.toolName === "read_board") event.input.seqs = [-1];
      if (event.toolName === "swarm_wait") event.input.mentions_only = "false";
    }
    if (request === "approve" && event.toolName === "status") {
      const allowed = await ctx.ui.confirm("Allow status?", "Check \x1b[2Jrequest");
      if (!allowed) return { block: true, reason: "Blocked by permission gate" };
    }
  });
}
