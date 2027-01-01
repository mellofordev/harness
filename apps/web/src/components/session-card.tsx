import type { Session } from "@harness/contracts";
import { CircleCheck, CircleSlash, Hourglass, MessagesSquare } from "lucide-react";
import { AgentLogo } from "@/components/agent-logo";
import { pathTo } from "@/lib/api";
import { ago, statusLabels } from "@/lib/format";

export function AgentKinds({ session }: { session: Session }) {
  return (
    <span className="flex shrink-0 gap-1">
      {session.agents.map(({ name }) => (
        <AgentLogo key={name} name={name} className="size-3.5" />
      ))}
    </span>
  );
}

export function StatusIcon({ status }: { status: Session["status"] }) {
  const label = statusLabels[status];
  if (status === "working") {
    return <i className="size-1.5 shrink-0 animate-pulse rounded-full bg-(--running)" role="img" aria-label={label} title={label} />;
  }
  const Icon = { waiting: Hourglass, answered: CircleCheck, stopped: CircleSlash }[status];
  return (
    <span title={label} className="shrink-0">
      <Icon className="size-3.5" aria-label={label} />
    </span>
  );
}

const plain = (text: string) =>
  text
    .replace(/^\s*\|.*$/gm, "")
    .replace(/\n\s*\n/g, "\n")
    .replace(/\*\*|__|`/g, "")
    .replace(/(^|\n)\s*(#+|>)\s+/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .trim();

// A session that was opened from the one being read.
export function SessionCard({ session }: { session: Session }) {
  const { id, title, answer, status, author, updatedAt } = session;
  return (
    <a
      href={pathTo(id)}
      className="press grid gap-2 rounded-xl border bg-(--panel) px-4 py-3 outline-none hover:border-input focus-visible:ring-2 focus-visible:ring-ring"
    >
      <span className="flex items-center gap-2.5">
        <MessagesSquare className="size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate text-sm font-medium">{title}</span>
        <AgentKinds session={session} />
      </span>
      {answer !== null && (
        <span className="line-clamp-3 text-[13px] leading-relaxed whitespace-pre-line text-muted-foreground [overflow-wrap:anywhere]">
          {plain(answer)}
        </span>
      )}
      <span className="flex items-center gap-2 text-xs text-muted-foreground">
        <span className={`flex items-center gap-1.5 ${status === "working" ? "text-(--running)" : ""}`}>
          <StatusIcon status={status} />
          {statusLabels[status]}
        </span>
        <span>·</span>
        <span className="truncate">Opened by {author}</span>
        <span className="ml-auto shrink-0 tabular-nums">{ago(updatedAt)}</span>
      </span>
    </a>
  );
}
