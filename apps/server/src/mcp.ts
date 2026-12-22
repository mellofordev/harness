import type { Client } from "@harness/contracts";
import { createORPCClient } from "@orpc/client";
import { RPCLink } from "@orpc/client/fetch";
import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";

// Lets a session in another tool, such as T3 Code, Claude Code or Codex in a terminal, join the board
// of the project it works in. Start it in that worktree, with Harness running.
const client: Client = createORPCClient(new RPCLink({ url: process.env.HARNESS_URL ?? "http://127.0.0.1:4317/rpc" }));
const folder = process.env.HARNESS_FOLDER ?? process.env.INIT_CWD ?? process.cwd();

const server = new McpServer({ name: "harness", version: "0.1.0" });
let joined: Promise<number> | undefined;

function threadId() {
  joined ??= (async () => {
    const name = process.env.HARNESS_AGENT ?? server.server.getClientVersion()?.name ?? "Agent";
    return (await client.join({ folder, agent: name.slice(0, 60) })).threadId;
  })().catch((cause) => {
    joined = undefined;
    throw cause;
  });
  return joined;
}

async function run(action: (threadId: number) => Promise<string>) {
  try {
    return { content: [{ type: "text" as const, text: await action(await threadId()) }] };
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    return {
      isError: true,
      content: [{ type: "text" as const, text: `Harness isn't reachable or refused the request: ${reason}` }],
    };
  }
}

const annotations = { openWorldHint: false, destructiveHint: false };

server.registerTool(
  "brief_me",
  {
    description:
      "Start here. Summarizes the project you work in: what other threads and sessions decided and are doing, worktrees, files changed in more than one of them, and open tasks.",
    inputSchema: z.object({}),
    annotations: { ...annotations, readOnlyHint: true },
  },
  () => run((id) => client.brief({ threadId: id })),
);

server.registerTool(
  "post",
  {
    description:
      "Share a decision or finding with everyone working on this project. Keep it to a few plain sentences.",
    inputSchema: z.object({ text: z.string().trim().min(1).max(4000) }),
    annotations,
  },
  ({ text }) => run((id) => client.post({ threadId: id, text })),
);

server.registerTool(
  "ask",
  {
    description:
      "Message the lead of another thread in this project. It wakes them, and their reply arrives in your inbox. Find thread numbers with brief_me.",
    inputSchema: z.object({ thread: z.int().positive(), text: z.string().trim().min(1).max(4000) }),
    annotations,
  },
  ({ thread, text }) => run((id) => client.ask({ threadId: id, to: thread, text })),
);

server.registerTool(
  "inbox",
  {
    description: "Read messages sent to you since you last checked.",
    inputSchema: z.object({}),
    annotations,
  },
  () => run((id) => client.inbox({ threadId: id })),
);

server.registerTool(
  "read",
  {
    description:
      "Read what other threads in this project said. Without after, it shows summaries and recent messages; with after, it pages through every message, oldest first.",
    inputSchema: z.object({ after: z.int().nonnegative().optional() }),
    annotations: { ...annotations, readOnlyHint: true },
  },
  ({ after }) => run((id) => client.read({ threadId: id, after })),
);

server.server.onclose = () => {
  if (!joined) process.exit(0);
  void joined
    .then((id) => client.leave({ threadId: id }))
    .catch(() => {})
    .finally(() => process.exit(0));
};
await server.connect(new StdioServerTransport());
