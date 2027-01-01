import type { z } from "zod";

export { claude } from "./claude.ts";
export { codex } from "./codex.ts";
export { SetupError } from "./environment.ts";
export { installed } from "./discovery.ts";

export interface AgentTool<Shape extends z.ZodRawShape = z.ZodRawShape> {
  name: string;
  description: string;
  input: z.ZodObject<Shape>;
  run(input: z.infer<z.ZodObject<Shape>>): Promise<string>;
}

export function defineTool<Shape extends z.ZodRawShape>(tool: AgentTool<Shape>) {
  return tool as unknown as AgentTool;
}

export interface AgentProvider {
  open(options: {
    cwd: string;
    instructions: string;
    tools: AgentTool[];
    // Lets the agent search the web and read pages. Commands stay offline either way.
    web?: boolean;
    signal: AbortSignal;
  }): Promise<AgentSession>;
}

// Each session accepts one turn at a time.
export interface AgentSession {
  readonly events: AsyncIterable<AgentEvent>;
  send(text: string): Promise<void>;
  // Adds a message to the running turn. False means it wasn't taken, such as when no turn is running.
  steer?(text: string): Promise<boolean>;
  // True when a turn can't end before the agent has read what was steered into it.
  readonly readsSteers?: boolean;
  interrupt(): Promise<void>;
  close(): Promise<void>;
}

export type Tokens = { input: number; output: number; cacheRead: number; cacheWrite: number; reasoning: number };

export type AgentEvent =
  | { type: "step"; text: string; failed?: boolean }
  | { type: "usage"; models: { model: string | null; tokens: Tokens }[] }
  // Tokens in the agent's context and how many fit.
  | { type: "context"; used: number; size: number }
  | { type: "turn.ended"; outcome: "completed" | "interrupted"; text: string }
  | { type: "error"; message: string };
