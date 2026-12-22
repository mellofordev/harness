import type { z } from "zod";

export { claude } from "./claude.ts";
export { codex } from "./codex.ts";
export { SetupError } from "./environment.ts";
export { discover, type Harness } from "./discovery.ts";

export interface AgentTool<Shape extends z.ZodRawShape = z.ZodRawShape> {
  name: string;
  description: string;
  input: z.ZodObject<Shape>;
  run(input: z.infer<z.ZodObject<Shape>>): Promise<string>;
}

export function defineTool<Shape extends z.ZodRawShape>(tool: AgentTool<Shape>) {
  return tool as unknown as AgentTool;
}

export type AgentChoice = { model: string; effort: string | null };
export type AgentOptions = {
  model: string | null;
  models: { value: string; name: string }[];
  effort: string | null;
  efforts: { value: string; name: string }[];
};

export interface AgentProvider {
  options(options: { cwd: string; signal: AbortSignal }): Promise<AgentOptions>;
  open(options: {
    cwd: string;
    instructions: string;
    tools: AgentTool[];
    signal: AbortSignal;
  }): Promise<AgentSession>;
}

// Each session accepts one turn at a time.
export interface AgentSession {
  readonly events: AsyncIterable<AgentEvent>;
  choose(choice: AgentChoice): Promise<void>;
  send(text: string): Promise<void>;
  interrupt(): Promise<void>;
  close(): Promise<void>;
}

export type Tokens = { input: number; output: number; cacheRead: number; cacheWrite: number; reasoning: number };

export type AgentEvent =
  | { type: "step"; text: string; failed?: boolean }
  | { type: "usage"; models: { model: string | null; tokens: Tokens }[] }
  | { type: "turn.ended"; outcome: "completed" | "interrupted"; text: string }
  | { type: "error"; message: string };
