import { spawn } from "node:child_process";
import { relative } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { z } from "zod";
import { executable, loginEnvironment } from "./environment.ts";
import type { AgentEvent, AgentProvider } from "./index.ts";

// Only the fields used by the board. App-server sends newline-delimited JSON-RPC.
type Packet = {
  id?: number;
  method?: string;
  error?: unknown;
  result?: {
    account?: { type: string };
    thread?: { id: string };
    turn?: { id: string };
    modelProvider?: string;
    sandbox?: { type: string };
    config?: { mcp_servers?: Record<string, unknown> };
  };
  params?: {
    threadId: string;
    turnId?: string;
    turn?: { id: string; status: string };
    item?: Item;
    tool?: string;
    arguments?: unknown;
  };
};

type Item = {
  type: string;
  text?: string;
  phase?: string | null;
  command?: string;
  changes?: { path: string }[];
};

function describe(item: Item, cwd: string) {
  if (item.type === "agentMessage" && item.phase === "commentary") return item.text;
  if (item.type === "commandExecution") {
    const script = item.command?.match(/^\S*sh -lc (['"]?)([\s\S]*)\1$/)?.[2];
    return `Ran ${script ?? item.command}`;
  }
  if (item.type === "fileChange") {
    return `Edited ${item.changes?.map((change) => relative(cwd, change.path)).join(", ")}`;
  }
}

export const codex: AgentProvider = {
  async open({ cwd, instructions, tools, model, signal }) {
    signal.throwIfAborted();
    const disabled = ["apps", "plugins", "hooks", "multi_agent", "browser_use", "computer_use"];
    const child = spawn(
      executable("codex"),
      [
        "app-server",
        "--stdio",
        ...disabled.flatMap((feature) => ["--disable", feature]),
        "-c",
        'web_search="disabled"',
        "-c",
        "agents.enabled=false",
      ],
      { cwd, env: loginEnvironment(), stdio: ["pipe", "pipe", "ignore"] },
    );

    const events = new PassThrough({ objectMode: true });
    const emit = (event: AgentEvent) => events.write(event);
    let nextId = 0;
    let threadId: string | undefined;
    let turnId: string | undefined;
    let answer = "";
    let closed = false;
    const pending = new Map<
      number,
      {
        resolve: (result: NonNullable<Packet["result"]>) => void;
        reject: (error: Error) => void;
      }
    >();

    function close() {
      if (closed) return;
      closed = true;
      signal.removeEventListener("abort", close);
      for (const call of pending.values()) call.reject(new Error("Codex disconnected."));
      pending.clear();
      events.end();
      child.stdin.end();
      child.kill();
    }
    signal.addEventListener("abort", close, { once: true });
    child.once("error", close);
    child.once("exit", close);
    child.stdin.on("error", close);

    function write(packet: object) {
      child.stdin.write(JSON.stringify(packet) + "\n");
    }
    function request(method: string, params: object) {
      return new Promise<NonNullable<Packet["result"]>>((resolve, reject) => {
        if (closed) return reject(new Error("Codex disconnected."));
        const id = ++nextId;
        pending.set(id, { resolve, reject });
        write({ id, method, params });
      });
    }

    async function callTool(id: number, name?: string, input?: unknown) {
      let text: string;
      let success = true;
      try {
        const tool = tools.find((tool) => tool.name === name);
        if (!tool) throw new Error(`Unknown tool ${name}`);
        text = await tool.run(tool.input.parse(input));
      } catch (error) {
        success = false;
        text = error instanceof Error ? error.message : String(error);
      }
      if (!closed) write({ id, result: { contentItems: [{ type: "inputText", text }], success } });
    }

    createInterface({ input: child.stdout }).on("line", (line) => {
      if (closed) return;
      let packet: Packet;
      try {
        packet = JSON.parse(line);
      } catch {
        return close();
      }
      const { id, method, params } = packet;
      if (id !== undefined) {
        if (method === "item/tool/call") {
          void callTool(id, params?.tool, params?.arguments);
          return;
        }
        if (method) {
          // Never approve tool execution or answer questions on the user's behalf.
          write({ id, error: { code: -32601, message: "Unsupported by the harness" } });
          return;
        }
        const call = pending.get(id);
        pending.delete(id);
        if (packet.error) call?.reject(new Error("Codex rejected a request. Check login and CLI version."));
        else call?.resolve(packet.result ?? {});
        return;
      }
      if (!threadId || params?.threadId !== threadId) return;
      if (method === "turn/started") turnId = params.turn?.id;
      if (!turnId) return;
      const item = params.item;
      if (method === "item/completed" && params.turnId === turnId && item) {
        const step = describe(item, cwd);
        if (step) emit({ type: "step", text: step });
        else if (item.type === "agentMessage") answer = item.text ?? "";
      }
      if (method !== "turn/completed" || params.turn?.id !== turnId) return;
      turnId = undefined;
      if (params.turn.status === "failed") {
        emit({ type: "error", message: "Codex failed. Check login and plan usage." });
        return;
      }
      const outcome = params.turn.status === "completed" ? "completed" : "interrupted";
      emit({ type: "turn.ended", outcome, text: answer });
    });

    try {
      await request("initialize", { clientInfo: { name: "harness", version: "0.1.0" }, capabilities: { experimentalApi: true, requestAttestation: false } });
      write({ method: "initialized" });
      const auth = await request("account/read", { refreshToken: false });
      if (auth.account?.type !== "chatgpt") throw new Error("Sign in with ChatGPT using codex login.");
      // The user's MCP servers run outside the sandbox. An empty mcp_servers override is merged with
      // their config rather than replacing it, so each server has to be turned off by name.
      const { config } = await request("config/read", { cwd, includeLayers: false });
      if (!config) throw new Error("Codex could not read its configuration.");
      const servers = Object.keys(config.mcp_servers ?? {});
      const started = await request("thread/start", {
        config: { mcp_servers: Object.fromEntries(servers.map((name) => [name, { enabled: false }])) },
        cwd,
        model,
        modelProvider: "openai",
        ephemeral: true,
        approvalPolicy: "never",
        sandbox: "workspace-write",
        developerInstructions: instructions,
        dynamicTools: tools.map(({ name, description, input }) => ({
          type: "function",
          name,
          description,
          inputSchema: z.toJSONSchema(input),
        })),
      });
      if (!started.thread?.id || started.modelProvider !== "openai" || started.sandbox?.type !== "workspaceWrite") {
        throw new Error("Codex could not start a sandboxed ChatGPT session.");
      }
      threadId = started.thread.id;
    } catch (error) {
      close();
      throw error;
    }

    return {
      events,
      async send(text) {
        answer = "";
        const started = await request("turn/start", {
          threadId,
          input: [{ type: "text", text, text_elements: [] }],
        });
        turnId = started.turn?.id;
      },
      async interrupt() {
        if (turnId) await request("turn/interrupt", { threadId, turnId });
      },
      async close() {
        close();
      },
    };
  },
};
