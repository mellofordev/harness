import { spawn } from "node:child_process";
import { relative } from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";
import { fromMcpServer } from "@agentclientprotocol/sdk/experimental/mcp-server";
import {
  client,
  McpOverAcpProvider,
  methods,
  ndJsonStream,
  type NewSessionRequest,
  PROTOCOL_VERSION,
  type RequestPermissionRequest,
  type SessionUpdate,
  type ToolCall,
  type Usage,
} from "@agentclientprotocol/sdk/unstable";
import { McpServer } from "@modelcontextprotocol/server";
import { loginEnvironment, SetupError } from "./environment.ts";
import type { AgentEvent, AgentProvider, AgentSession, AgentTool, Tokens } from "./index.ts";

export const toolServer = "harness_board";

export type Adapter = {
  name: string;
  script: string;
  env: Record<string, string>;
  mode: string;
  meta?: Record<string, unknown>;
  readsSteers?: boolean;
};
// An extension that the Claude Code and Codex adapters share.
const steeringMethod = "_session/steering";
const denialLimit = 3;
type OpenOptions = Parameters<AgentProvider["open"]>[0];
type Launch = { cwd: string; signal: AbortSignal; web?: boolean };

function start(adapter: Adapter, { cwd, signal }: Launch, app: ReturnType<typeof client>, onClose = () => {}) {
  signal.throwIfAborted();
  const child = spawn(process.execPath, [adapter.script], {
    cwd,
    env: { ...loginEnvironment(), ...adapter.env },
    stdio: ["pipe", "pipe", "ignore"],
  });
  const connection = app.connect(
    ndJsonStream(
      Writable.toWeb(child.stdin),
      Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>,
    ),
  );
  function close() {
    signal.removeEventListener("abort", close);
    connection.close();
    child.kill();
    onClose();
  }
  signal.addEventListener("abort", close, { once: true });
  child.once("error", close);
  child.once("exit", close);
  child.stdin.on("error", close);
  return { agent: connection.agent, close };
}

async function initialize(agent: ReturnType<typeof start>["agent"]) {
  const { agentCapabilities, protocolVersion, _meta } = await agent.request(methods.agent.initialize, {
    protocolVersion: PROTOCOL_VERSION,
    clientInfo: { name: "harness", version: "0.1.0" },
    clientCapabilities: { elicitation: { form: {} } },
  });
  const steering = (_meta?.steering as { supported?: unknown } | undefined)?.supported === true;
  return { capabilities: protocolVersion === PROTOCOL_VERSION ? agentCapabilities : undefined, steering };
}

export function acpProvider(prepare: (launch: Launch) => Promise<Adapter>): AgentProvider {
  return {
    open: async (options) => openAcp(await prepare(options), options),
  };
}

function serve(tools: AgentTool[]) {
  return fromMcpServer(() => {
    const server = new McpServer({ name: toolServer, version: "0.1.0" });
    for (const { name, description, input, run } of tools) {
      server.registerTool(
        name,
        {
          description,
          inputSchema: input,
          annotations: { destructiveHint: false, openWorldHint: false },
        },
        async (args) => ({ content: [{ type: "text", text: await run(args) }] }),
      );
    }
    return server;
  });
}

function rejection({ options }: RequestPermissionRequest) {
  const option = options.find(({ kind }) => kind === "reject_once");
  return option
    ? { outcome: { outcome: "selected" as const, optionId: option.optionId } }
    : { outcome: { outcome: "cancelled" as const } };
}

function describe({ kind, title, locations, rawInput }: ToolCall, cwd: string) {
  const files = [...new Set(locations?.map(({ path }) => relative(cwd, path) || "."))].join(", ");
  const command = (rawInput as { command?: unknown } | undefined)?.command;
  switch (kind) {
    case "execute":
      return `Ran ${typeof command === "string" ? command : title}`;
    case "edit":
      return files ? `Edited ${files}` : title;
    case "read":
      return files ? `Read ${files}` : title;
    default:
      return title;
  }
}

function count(source: Record<string, unknown>, ...keys: string[]) {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  }
  return 0;
}

// Input excludes cache reads and writes, and output includes reasoning, in both adapters.
function tokens(source: unknown): Tokens {
  const counts = (source ?? {}) as Record<string, unknown>;
  return {
    input: count(counts, "inputTokens"),
    output: count(counts, "outputTokens"),
    cacheRead: count(counts, "cachedReadTokens", "cachedInputTokens"),
    cacheWrite: count(counts, "cachedWriteTokens", "cacheWriteInputTokens"),
    reasoning: count(counts, "thoughtTokens", "reasoningOutputTokens"),
  };
}

// The per-model rows in _meta.quota also count Claude's subagents, which usage leaves out.
function usageByModel(usage: Usage | null | undefined, meta: Record<string, unknown> | null | undefined) {
  const rows = (meta?.quota as { model_usage?: unknown } | undefined)?.model_usage;
  const models = Array.isArray(rows)
    ? rows.map((row: { model?: unknown; token_count?: unknown }) => ({
        model: typeof row?.model === "string" ? row.model : null,
        tokens: tokens(row?.token_count),
      }))
    : usage
      ? [{ model: null, tokens: tokens(usage) }]
      : [];
  return models.filter(({ tokens }) => Object.values(tokens).some(Boolean));
}

export async function openAcp(adapter: Adapter, options: OpenOptions): Promise<AgentSession> {
  const { cwd, instructions, tools, signal } = options;
  const events = new PassThrough({ objectMode: true });
  const emit = (event: AgentEvent) => {
    if (!events.writableEnded) events.write(event);
  };

  let message = "";
  let messageId: string | null | undefined;
  let denied = false;
  let interrupted = false;
  const calls = new Map<string, ToolCall>();

  function flushMessage() {
    const text = message.trim();
    message = "";
    if (text) emit({ type: "step", text });
  }
  function finish(call: ToolCall) {
    if (!calls.delete(call.toolCallId)) return;
    if (!JSON.stringify([call.title, call.name, call.rawInput]).includes(toolServer)) {
      emit({ type: "step", text: describe(call, cwd), ...(call.status === "failed" ? { failed: true } : {}) });
    }
  }
  function update(change: SessionUpdate) {
    if (change.sessionUpdate === "usage_update" && change.size > 0) {
      emit({ type: "context", used: change.used, size: change.size });
    }
    if (change.sessionUpdate === "agent_message_chunk" && change.content.type === "text") {
      if (change.messageId !== messageId) flushMessage();
      messageId = change.messageId;
      message += change.content.text;
    }
    if (change.sessionUpdate === "tool_call") {
      flushMessage();
      calls.set(change.toolCallId, change);
    }
    if (change.sessionUpdate === "tool_call_update") {
      const call = calls.get(change.toolCallId);
      if (!call) return;
      const known = Object.entries(change).filter(([, value]) => value !== null && value !== undefined);
      Object.assign(call, Object.fromEntries(known));
    }
    if (change.sessionUpdate === "tool_call" || change.sessionUpdate === "tool_call_update") {
      const call = calls.get(change.toolCallId);
      if (call && (call.status === "completed" || call.status === "failed")) finish(call);
    }
  }

  const board = serve(tools);
  const provider = new McpOverAcpProvider();
  const app = client({ name: "harness" })
    .onRequest(methods.client.mcp.message, provider.handleRequest)
    .onRequest(methods.client.session.requestPermission, ({ params }) => {
      denied = true;
      return rejection(params);
    })
    .onRequest(methods.client.elicitation.create, () => ({ action: "decline" as const }))
    .onNotification(methods.client.session.update, ({ params }) => update(params.update));
  const { agent, close } = start(adapter, options, app, () => {
    void board.close().catch(() => {});
    events.end();
  });
  try {
    const { capabilities, steering } = await initialize(agent);
    if (!capabilities?.mcpCapabilities?.acp || !capabilities.sessionCapabilities?.systemPrompt) {
      throw new SetupError(`${adapter.name} can't use the message board. Update its CLI.`);
    }
    const registration = provider.registerServer(agent, { name: toolServer, handler: board.handler });
    const request: NewSessionRequest = {
      cwd,
      mcpServers: [registration.declaration],
      systemPrompt: { mode: "append", content: [{ type: "text", text: instructions }] },
      _meta: adapter.meta,
    };
    const { sessionId } = await agent.request(methods.agent.session.new, request);
    await agent.request(methods.agent.session.setMode, { sessionId, modeId: adapter.mode });

    async function prompt(text: string) {
      message = "";
      calls.clear();
      denied = false;
      const { stopReason, usage, _meta } = await agent.request(methods.agent.session.prompt, {
        sessionId,
        prompt: [{ type: "text", text }],
      });
      for (const call of calls.values()) finish(call);
      const models = usageByModel(usage, _meta);
      if (models.length) emit({ type: "usage", models });
      return stopReason;
    }
    async function runTurn(text: string) {
      let stopReason = await prompt(text);
      // Codex ends its turn when a permission request is rejected.
      for (let i = 0; i < denialLimit && stopReason === "cancelled" && denied && !interrupted; i++) {
        stopReason = await prompt(
          "Your request for more permissions was denied, and asking again won't help. Continue without it.",
        );
      }
      if (stopReason === "end_turn") {
        emit({ type: "turn.ended", outcome: "completed", text: message.trim() });
      } else if (stopReason === "cancelled" && interrupted) {
        emit({ type: "turn.ended", outcome: "interrupted", text: "" });
      } else emit({ type: "error", message: `${adapter.name} stopped early (${stopReason}).` });
    }

    return {
      events,
      async send(text) {
        interrupted = false;
        runTurn(text).catch((cause) => {
          if (signal.aborted) return;
          console.error(`${adapter.name}:`, cause);
          emit({ type: "error", message: `${adapter.name} failed. Check login and plan usage.` });
        });
      },
      ...(steering
        ? {
            readsSteers: adapter.readsSteers,
            async steer(text: string) {
              const { outcome } = await agent.request<{ outcome: string }>(steeringMethod, {
                sessionId,
                prompt: [{ type: "text", text }],
                _meta: { steering: { idleBehavior: "promptRequired" } },
              });
              return outcome === "injected";
            },
          }
        : {}),
      async interrupt() {
        interrupted = true;
        await agent.notify(methods.agent.session.cancel, { sessionId });
      },
      async close() {
        close();
      },
    };
  } catch (error) {
    close();
    throw error;
  }
}
