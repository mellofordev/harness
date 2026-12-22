import { relative } from "node:path";
import { PassThrough } from "node:stream";
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { AgentEvent, AgentProvider } from "./index.ts";
import { executable, loginEnvironment } from "./environment.ts";

const toolServer = "harness";

function describe(name: string, input: Record<string, unknown>, cwd: string) {
  const file = typeof input.file_path === "string" ? relative(cwd, input.file_path) : "";
  switch (name) {
    case "Bash":
      return `Ran ${input.command}`;
    case "Write":
    case "Edit":
      return `Edited ${file}`;
    case "Read":
      return `Read ${file}`;
    case "Glob":
    case "Grep":
      return `Searched for ${input.pattern}`;
    default:
      return `Used ${name}`;
  }
}

export const claude: AgentProvider = {
  async open({ cwd, instructions, tools, model, signal }) {
    const { createSdkMcpServer, query, tool } = await import("@anthropic-ai/claude-agent-sdk");
    signal.throwIfAborted();
    const input = new PassThrough({ objectMode: true });
    const conversation = query({
      prompt: input,
      options: {
        pathToClaudeCodeExecutable: executable("claude"),
        env: { ...loginEnvironment(), CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1" },
        cwd,
        model,
        systemPrompt: { type: "preset", preset: "claude_code", append: instructions },
        persistSession: false,
        tools: ["Bash", "Read", "Write", "Edit", "Glob", "Grep"],
        allowedTools: [`mcp__${toolServer}`],
        mcpServers: {
          [toolServer]: createSdkMcpServer({
            name: toolServer,
            alwaysLoad: true,
            tools: tools.map(({ name, description, input, run }) =>
              tool(name, description, input.shape, async (args) => ({
                content: [{ type: "text", text: await run(args) }],
              })),
            ),
          }),
        },
        strictMcpConfig: true,
        settingSources: [],
        settings: { disableAllHooks: true },
        // Edits stay in cwd and shell commands stay in the sandbox. Anything else is denied.
        permissionMode: "acceptEdits",
        sandbox: {
          enabled: true,
          failIfUnavailable: true,
          autoAllowBashIfSandboxed: true,
          allowUnsandboxedCommands: false,
        },
      },
    });
    function close() {
      signal.removeEventListener("abort", close);
      input.end();
      conversation.close();
    }
    signal.addEventListener("abort", close, { once: true });
    try {
      const info = await conversation.accountInfo();
      if (info.apiProvider !== "firstParty" || !info.subscriptionType || info.apiKeySource) {
        throw new Error("Sign in with a Claude subscription using claude auth login.");
      }
    } catch (error) {
      close();
      throw error;
    }

    let interrupted = false;
    async function* events(): AsyncIterable<AgentEvent> {
      let commentary = "";
      for await (const event of conversation) {
        if (event.type === "assistant") {
          for (const block of event.message.content) {
            if (block.type === "text") commentary = block.text.trim();
            if (block.type !== "tool_use") continue;
            if (commentary) yield { type: "step", text: commentary };
            commentary = "";
            if (block.name.startsWith(`mcp__${toolServer}__`)) continue;
            yield { type: "step", text: describe(block.name, block.input as Record<string, unknown>, cwd) };
          }
        }
        if (event.type !== "result") continue;
        commentary = "";
        if (interrupted) {
          interrupted = false;
          yield { type: "turn.ended", outcome: "interrupted", text: "" };
        } else if (event.subtype !== "success" || event.is_error) {
          yield { type: "error", message: "Claude Code failed. Check login and plan usage." };
          return;
        } else {
          yield { type: "turn.ended", outcome: "completed", text: event.result };
        }
      }
    }

    return {
      events: events(),
      async send(text) {
        const message: SDKUserMessage = {
          type: "user",
          message: { role: "user", content: text },
          parent_tool_use_id: null,
        };
        input.write(message);
      },
      async interrupt() {
        interrupted = true;
        await conversation.interrupt();
      },
      async close() {
        close();
      },
    };
  },
};
