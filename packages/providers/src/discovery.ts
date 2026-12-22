import { locate } from "./environment.ts";

const known = [
  { name: "Claude Code", commands: ["claude"], supported: true },
  { name: "Codex", commands: ["codex"], supported: true },
  { name: "Gemini CLI", commands: ["gemini"], supported: false },
  { name: "Grok", commands: ["grok"], supported: false },
  { name: "Antigravity", commands: ["antigravity", "agy"], supported: false },
  { name: "Cursor", commands: ["cursor-agent"], supported: false },
  { name: "OpenCode", commands: ["opencode"], supported: false },
  { name: "Amp", commands: ["amp"], supported: false },
  { name: "GitHub Copilot", commands: ["copilot"], supported: false },
  { name: "Qwen Code", commands: ["qwen"], supported: false },
];

export type Harness = { name: string; command: string | null; supported: boolean };

export function discover(): Harness[] {
  return known.map(({ name, commands, supported }) => ({
    name,
    command: commands.find((command) => locate(command)) ?? null,
    supported,
  }));
}
