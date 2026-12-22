import { Readable, Writable } from "node:stream";
import {
  agent,
  McpOverAcpCaller,
  methods,
  ndJsonStream,
  type McpServerAcp,
  RequestError,
  type SessionConfigOption,
  type SessionUpdate,
} from "@agentclientprotocol/sdk/unstable";

const sessionId = "session";
const mcp = new McpOverAcpCaller();
const supportsBoard = process.env.SCRIPT !== "no-board";
let serverId = "";
let instructions = "";
let mode = "";
let cancel = () => {};
const chosen: Record<string, string> = {
  model: process.env.SCRIPT === "default" ? "default" : "small",
  effort: "low",
};
const configOptions = (): SessionConfigOption[] =>
  Object.entries({ model: ["default", "small", "big", "paid"], effort: ["default", "low", "high", "endless"] }).map(([id, values]) => ({
    id,
    name: id,
    type: "select",
    category: id === "model" ? "model" : "thought_level",
    currentValue: chosen[id]!,
    options: values.map((value) => ({ value, name: value.toUpperCase(), description: value === "default" ? "BIG" : "" })),
  }));

agent({ name: "scripted" })
  .onRequest(methods.agent.initialize, ({ params }) => ({
    protocolVersion: params.protocolVersion,
    agentCapabilities: {
      mcpCapabilities: { acp: supportsBoard },
      sessionCapabilities: { systemPrompt: {}, options: {} },
    },
  }))
  .onRequest(methods.agent.session.new, ({ params }) => {
    serverId = (params.mcpServers[0] as McpServerAcp).serverId;
    instructions = JSON.stringify(params.systemPrompt);
    return { sessionId, configOptions: configOptions() };
  })
  .onRequest(methods.agent.session.options, () => ({ configOptions: configOptions() }))
  .onRequest(methods.agent.session.setConfigOption, ({ params }) => {
    if (params.value === "paid") {
      const details = "API error: 429 Usage credits are required for this model · model not changed";
      throw new RequestError(-32603, "Internal error", { details });
    }
    chosen[params.configId] = String(params.value);
    return { configOptions: configOptions() };
  })
  .onRequest(methods.agent.session.setMode, ({ params }) => {
    mode = params.modeId;
    return {};
  })
  .onNotification(methods.agent.session.cancel, () => cancel())
  .onNotification(methods.agent.mcp.message, mcp.handleNotification)
  .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
    const update = (update: SessionUpdate) =>
      client.notify(methods.client.session.update, { sessionId, update });
    const say = (text: string, messageId: string) =>
      update({ sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text } });
    const [block] = params.prompt;
    const prompt = block?.type === "text" ? block.text : "";

    if (prompt === "work") {
      await say("Looking ", "a");
      await say("around", "a");
      await say("Second thought", "b");
      await update({ sessionUpdate: "tool_call", toolCallId: "1", title: "Edit", kind: "edit", status: "pending" });
      await update({
        sessionUpdate: "tool_call_update",
        toolCallId: "1",
        status: "completed",
        locations: [{ path: `${process.cwd()}/src/a.ts` }],
      });
      await update({
        sessionUpdate: "tool_call",
        toolCallId: "2",
        title: "mcp__harness_board__echo",
        status: "completed",
      });
      const result = await mcp.request(client, serverId, "tools/call", { name: "echo", arguments: { text: "hi" } });
      await say(JSON.stringify([result, instructions, mode]), "c");
    }
    if (prompt === "escalate") {
      const { outcome } = await client.request(methods.client.session.requestPermission, {
        sessionId,
        toolCall: { toolCallId: "3" },
        options: [
          { optionId: "yes", name: "Yes", kind: "allow_once" },
          { optionId: "no", name: "No", kind: "reject_once" },
        ],
      });
      return { stopReason: outcome.outcome === "selected" && outcome.optionId === "no" ? "cancelled" : "refusal" };
    }
    if (prompt.includes("was denied")) await say("Did it another way", "d");
    if (prompt === "ask") {
      const answer = await client.request(methods.client.elicitation.create, {
        sessionId,
        mode: "form",
        message: "Red or blue?",
        requestedSchema: { type: "object", properties: {} },
      });
      await say(answer.action, "e");
    }
    if (prompt === "wait") {
      await new Promise<void>((resolve) => (cancel = resolve));
      return { stopReason: "cancelled" };
    }
    if (prompt === "choice") await say(`${chosen.model} ${chosen.effort}`, "f");
    if (prompt === "refuse") return { stopReason: "refusal" };
    if (prompt === "usage") {
      const usage = { totalTokens: 18, inputTokens: 3, outputTokens: 5, cachedReadTokens: 10, thoughtTokens: 2 };
      return { stopReason: "end_turn", usage };
    }
    if (prompt === "quota") {
      const count = { inputTokens: 3, outputTokens: 5, cachedInputTokens: 10, cacheWriteInputTokens: 4 };
      const model_usage = [
        { model: "big", token_count: count },
        { model: "small", token_count: { inputTokens: 1, outputTokens: 1, cachedWriteTokens: 2 } },
        { model: "idle", token_count: { inputTokens: 0 } },
      ];
      return { stopReason: "end_turn", usage: { totalTokens: 1, inputTokens: 1, outputTokens: 0 }, _meta: { quota: { model_usage } } };
    }
    if (prompt === "crash") process.exit(1);
    return { stopReason: "end_turn" };
  })
  .connect(
    ndJsonStream(
      Writable.toWeb(process.stdout),
      Readable.toWeb(process.stdin) as unknown as ReadableStream<Uint8Array>,
    ),
  );
