import type { AgentStatus } from "@harness/contracts";

const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
export const time = (date: string) => clock.format(new Date(date));

export function ago(date: string) {
  const minutes = Math.floor((Date.now() - Date.parse(date)) / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 60 * 24) return `${Math.floor(minutes / 60)}h`;
  return `${Math.floor(minutes / (60 * 24))}d`;
}

export const folderName = (path: string) => path.split("/").at(-1) || path;

export const stateLabels: Record<AgentStatus["state"], string> = {
  idle: "Idle",
  starting: "Starting",
  working: "Working",
  waiting: "Waiting for a reply",
  error: "Stopped",
};

export const authorColor = (author: string) =>
  author === "Claude Code" ? "text-(--claude)" : author === "Codex" ? "text-(--codex)" : "text-foreground";
