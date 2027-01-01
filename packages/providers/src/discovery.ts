import { locate } from "./environment.ts";

const commands = { "Claude Code": "claude", Codex: "codex" };

export const installed = (agent: keyof typeof commands) => locate(commands[agent]) !== null;
