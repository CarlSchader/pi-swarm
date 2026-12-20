import { fauxAssistantMessage as reply, fauxProvider, fauxText, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function fixture(pi: ExtensionAPI) {
  const faux = fauxProvider({ api: "offline", models: [{ id: "local" }] });
  pi.registerProvider(faux.provider);
  if (process.env.PI_SWARM_MEMBER) {
    faux.setResponses([reply("pending-worker-report")]);
    return;
  }
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  pi.registerCommand("release", { handler: async () => release() });
  pi.on("before_agent_start", event => {
    const prompt = event.messageType === "user" ? event.prompt : event.message.content;
    if (prompt === "/swarm cancelled") {
      faux.setResponses([(_ctx, options) => {
        if (!options?.signal?.aborted) pi.appendEntry("unexpected-request", {});
        return reply("Cancelled task should not run");
      }]);
    } else if (prompt === "/swarm busy" || prompt === "/swarm deliver") {
      faux.setResponses([
        reply(fauxToolCall("swarm", { action: "add", name: "qa", role: "verifier", brief: "Send evidence" }), { stopReason: "toolUse" }),
        async (_ctx, options) => {
          // Hold this request open until the client observes the worker report, then cancels or releases it.
          const signal = options!.signal!;
          if (!signal.aborted) await Promise.race([ready, new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }))]);
          return reply([fauxText("Checking."), fauxToolCall("swarm_wait", {})], { stopReason: "toolUse" });
        },
        ({ messages }) => {
          const reports = messages.filter(m => m.role === "user" && JSON.stringify(m.content).includes("pending-worker-report"));
          pi.appendEntry("reports-delivered", { count: reports.length });
          return reply(fauxToolCall("swarm", { action: "finish", summary: "Checked" }), { stopReason: "toolUse" });
        },
        reply("Done."),
      ]);
    } else {
      faux.setResponses([({ messages }) => {
        pi.appendEntry("next-request", {
          user: JSON.stringify(messages).includes("user-steering"),
          stale: JSON.stringify(messages).includes("pending-worker-report"),
          tools: getCurrentTools(messages).map(tool => tool.name),
        });
        return reply("new response");
      }]);
    }
  });
}
