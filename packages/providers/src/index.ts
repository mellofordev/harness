import type { z } from "zod";

export { claude } from "./claude.ts";
export { codex } from "./codex.ts";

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
    model?: string;
    signal: AbortSignal;
  }): Promise<AgentSession>;
}

// Each session accepts one turn at a time.
export interface AgentSession {
  readonly events: AsyncIterable<AgentEvent>;
  send(text: string): Promise<void>;
  interrupt(): Promise<void>;
  close(): Promise<void>;
}

export type AgentEvent =
  | { type: "step"; text: string }
  | { type: "turn.ended"; outcome: "completed" | "interrupted"; text: string }
  | { type: "error"; message: string };
