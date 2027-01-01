import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { agentNames, type AgentName } from "@harness/contracts";
import type { AgentEvent, AgentProvider, AgentTool } from "@harness/providers";
import { createRouterClient } from "@orpc/server";
import { createHarness } from "../src/harness.ts";
import { openStore } from "../src/store.ts";

export const settle = async () => {
  for (let i = 0; i < 5; i++) await setImmediate();
};

// Each open session pushes its stream and tools, and closing one goes back to the session before it.
export function fakeAgent() {
  const sessions: { stream: PassThrough; tools: AgentTool[] }[] = [];
  let events = new PassThrough({ objectMode: true });
  let tools: AgentTool[] = [];
  const top = () => {
    const last = sessions.at(-1);
    if (last) ({ stream: events, tools } = last);
  };
  const agent = {
    received: [] as string[],
    opened: 0,
    cwd: "",
    web: undefined as boolean | undefined,
    instructions: "",
    failure: undefined as Error | undefined,
    ready: Promise.resolve(),
    sessions,
    steered: [] as string[],
    steer: undefined as undefined | (() => Promise<boolean>),
    readsSteers: false,
    emit(event: AgentEvent) {
      events.write(event);
      return settle();
    },
    say: (text: string) => agent.emit({ type: "turn.ended", outcome: "completed", text }),
    call(name: string, input: object = {}) {
      const tool = tools.find((tool) => tool.name === name);
      if (!tool) throw new Error(`${name} isn't one of ${tools.map((tool) => tool.name).join(", ")}`);
      return tool.run(tool.input.parse(input));
    },
  };
  const provider: AgentProvider = {
    async open(options) {
      agent.opened++;
      agent.cwd = options.cwd;
      agent.web = options.web;
      agent.instructions = options.instructions;
      await agent.ready;
      if (agent.failure) throw agent.failure;
      const stream = new PassThrough({ objectMode: true });
      const session = { stream, tools: options.tools };
      sessions.push(session);
      top();
      return {
        events: stream,
        async send(text) {
          agent.received.push(text);
        },
        ...(agent.steer
          ? {
              readsSteers: agent.readsSteers,
              async steer(text: string) {
                agent.steered.push(text);
                return agent.steer!();
              },
            }
          : {}),
        async interrupt() {
          stream.write({ type: "turn.ended", outcome: "interrupted", text: "" });
        },
        async close() {
          stream.end();
          const index = sessions.indexOf(session);
          if (index !== -1) sessions.splice(index, 1);
          top();
        },
      };
    },
  };
  return { agent, provider };
}

// One of an agent's open connections, counted from the first.
export function connection(agent: ReturnType<typeof fakeAgent>["agent"], index: number) {
  const { stream, tools } = agent.sessions[index]!;
  return {
    call(name: string, input: object = {}) {
      const tool = tools.find((tool) => tool.name === name)!;
      return tool.run(tool.input.parse(input));
    },
    async say(text = "") {
      stream.write({ type: "turn.ended", outcome: "completed", text });
      await settle();
    },
  };
}

export function setup(t: TestContext, { path = ":memory:", installed = [...agentNames] as AgentName[] } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "harness-"));
  const store = openStore(path === ":memory:" ? path : join(directory, path));
  const claude = fakeAgent();
  const codex = fakeAgent();
  const providers: Record<AgentName, AgentProvider> = {
    "Claude Code": claude.provider,
    Codex: codex.provider,
  };
  const harness = createHarness(store, providers, directory, () => installed);
  t.after(() => {
    harness.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const client = createRouterClient(harness.router);
  const folder = join(directory, "research");
  mkdirSync(folder);
  return {
    client,
    store,
    providers,
    directory,
    installed,
    claude: claude.agent,
    codex: codex.agent,
    async start(text: string) {
      await client.start({ text, folder });
      await settle();
    },
    async session(id = 1) {
      return (await client.overview()).sessions.find((session) => session.id === id)!;
    },
    async log(sessionId = 1) {
      return (await client.messages({ sessionId })).map(({ kind, author, text }) => `${kind} ${author}: ${text}`);
    },
  };
}
