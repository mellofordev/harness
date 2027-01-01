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
  RequestError,
  type RequestPermissionRequest,
  type SessionConfigOption,
  type SessionUpdate,
  type ToolCall,
  type Usage,
} from "@agentclientprotocol/sdk/unstable";
import { McpServer } from "@modelcontextprotocol/server";
import { loginEnvironment, SetupError } from "./environment.ts";
import type { AgentEvent, AgentOptions, AgentProvider, AgentSession, AgentTool, Tokens } from "./index.ts";

export const toolServer = "harness_board";

export type Adapter = {
  name: string;
  script: string;
  env: Record<string, string>;
  mode: string;
  meta?: Record<string, unknown>;
  hiddenEfforts?: string[];
};
const denialLimit = 3;
type OpenOptions = Parameters<AgentProvider["open"]>[0];
type Launch = { cwd: string; signal: AbortSignal };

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
  const { agentCapabilities, protocolVersion } = await agent.request(methods.agent.initialize, {
    protocolVersion: PROTOCOL_VERSION,
    clientInfo: { name: "harness", version: "0.1.0" },
    clientCapabilities: { elicitation: { form: {} } },
  });
  return protocolVersion === PROTOCOL_VERSION ? agentCapabilities : undefined;
}

function select(options: SessionConfigOption[] | null | undefined, category: string) {
  const option = options?.find((option) => option.category === category);
  if (option?.type !== "select") return;
  return {
    id: option.id,
    current: option.currentValue,
    values: option.options.flatMap((item) => ("options" in item ? item.options : [item])),
  };
}

export async function readOptions(adapter: Adapter, launch: Launch): Promise<AgentOptions> {
  const { agent, close } = start(adapter, launch, client({ name: "harness" }));
  try {
    const capabilities = await initialize(agent);
    if (!capabilities?.sessionCapabilities?.options) {
      return { model: null, models: [], effort: null, efforts: [] };
    }
    const { configOptions } = await agent.request(methods.agent.session.options, {
      cwd: launch.cwd,
      _meta: adapter.meta,
    });
    const model = select(configOptions, "model");
    const effort = select(configOptions, "thought_level");
    // An agent's "default" entry repeats another one, so point to the entry it stands for.
    const fallback = model?.values.find(({ value }) => value === "default")?.description;
    const named = model?.values.find(({ value, name }) => value !== "default" && name === fallback);
    const current = model?.current === "default" ? (named?.value ?? "default") : model?.current;
    const list = (values: { value: string; name: string }[] = []) =>
      values.map(({ value, name }) => ({
        value,
        name: name === "Xhigh" ? "Extra high" : name.replace(/ \(recommended\)$/, ""),
      }));
    return {
      model: current ?? null,
      models: list(model?.values).filter(({ value }) => value !== "default" || current === "default"),
      effort: effort?.current ?? null,
      efforts: list(effort?.values).filter(
        ({ value }) => !adapter.hiddenEfforts?.includes(value) && (value !== "default" || effort?.current === "default"),
      ),
    };
  } finally {
    close();
  }
}

export function acpProvider(prepare: (launch: Launch) => Promise<Adapter>): AgentProvider {
  return {
    options: async (launch) => readOptions(await prepare(launch), launch),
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
    const capabilities = await initialize(agent);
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
    const session = await agent.request(methods.agent.session.new, request);
    const { sessionId } = session;
    let { configOptions } = session;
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

    async function set(category: string, value: string) {
      const option = select(configOptions, category);
      if (!option || option.current === value) return;
      const request = { sessionId, configId: option.id, value };
      ({ configOptions } = await agent.request(methods.agent.session.setConfigOption, request));
    }

    return {
      events,
      async choose({ model, effort }) {
        const models = select(configOptions, "model");
        const name = models?.values.find(({ value }) => value === model)?.name;
        if (!name) throw new SetupError(`${adapter.name} no longer offers ${model}. Choose another model.`);
        await set("model", model).catch((cause) => {
          const detail = cause instanceof RequestError && (cause.data as { details?: unknown } | undefined)?.details;
          const reason = typeof detail === "string" ? ` ${detail.replace(/^API error: \d+ /, "").replace(/ · .*/, "")}.` : "";
          throw new SetupError(`${adapter.name} can't use ${name}.${reason} Choose another model.`, { cause });
        });
        // Models can differ in the levels they support. An unsupported one leaves the model's default.
        const supported = select(configOptions, "thought_level")?.values.some(({ value }) => value === effort);
        if (effort && supported) await set("thought_level", effort);
      },
      async send(text) {
        interrupted = false;
        runTurn(text).catch((cause) => {
          if (signal.aborted) return;
          console.error(`${adapter.name}:`, cause);
          emit({ type: "error", message: `${adapter.name} failed. Check login and plan usage.` });
        });
      },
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
