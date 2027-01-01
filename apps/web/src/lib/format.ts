import type { AgentStatus, Session } from "@harness/contracts";

const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
export const time = (date: string) => clock.format(new Date(date));

export function ago(date: string) {
  const minutes = Math.floor((Date.now() - Date.parse(date)) / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 60 * 24) return `${Math.floor(minutes / 60)}h`;
  return `${Math.floor(minutes / (60 * 24))}d`;
}

export const compact = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });

export const folderName = (path: string) => path.split("/").at(-1) || path;

export const stateLabels: Record<AgentStatus["state"], string> = {
  idle: "Idle",
  starting: "Starting",
  working: "Working",
  waiting: "Waiting for the others",
  error: "Stopped",
};

export const statusLabels: Record<Session["status"], string> = {
  working: "Working",
  waiting: "Waiting for other sessions",
  answered: "Answered",
  stopped: "Stopped",
};
