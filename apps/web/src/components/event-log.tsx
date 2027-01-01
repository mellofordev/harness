import type { Entry } from "@harness/contracts";
import { CircleAlert, FileText, MessageSquare, Milestone, TerminalSquare } from "lucide-react";
import { useMemo, useState } from "react";
import { AgentLogo } from "@/components/agent-logo";
import { time } from "@/lib/format";

type Filter = "all" | "messages" | "work" | "problems";

const filters: { value: Filter; name: string }[] = [
  { value: "all", name: "All" },
  { value: "messages", name: "Messages" },
  { value: "work", name: "Work" },
  { value: "problems", name: "Problems" },
];

const problem = (entry: Entry) =>
  (entry.kind === "step" && entry.text.startsWith("Failed: ")) ||
  (entry.kind === "notice" && /stopped|failed|turn limit|restarted|without posting|still open/.test(entry.text));

function matches(entry: Entry, filter: Filter) {
  if (filter === "all") return true;
  if (filter === "problems") return problem(entry);
  if (filter === "work") return entry.kind === "step";
  return entry.kind === "chat" || entry.kind === "board";
}

function Icon({ entry }: { entry: Entry }) {
  if (problem(entry)) return <CircleAlert className="size-3.5 text-destructive" />;
  if (entry.kind === "step") return <TerminalSquare className="size-3.5 text-muted-foreground" />;
  if (entry.kind === "checkpoint") return <Milestone className="size-3.5 text-muted-foreground" />;
  if (entry.kind === "notice") return <FileText className="size-3.5 text-muted-foreground" />;
  return <MessageSquare className="size-3.5 text-muted-foreground" />;
}

function describe(entry: Entry) {
  if (entry.kind === "notice") return `${entry.author} ${entry.text}`;
  if (entry.kind === "checkpoint") return `Checkpoint: ${entry.text}`;
  const text = entry.kind === "step" && entry.text.startsWith("Failed: ") ? entry.text.slice(8) : entry.text;
  const to = entry.to ? ` → ${entry.to}` : entry.fromThread ? ` (from thread ${entry.fromThread})` : "";
  return entry.kind === "step" ? text : `${entry.author}${to}: ${text}`;
}

export function EventLog({ entries }: { entries: Entry[] }) {
  const [filter, setFilter] = useState<Filter>("all");
  const counts = useMemo(
    () => Object.fromEntries(filters.map(({ value }) => [value, entries.filter((entry) => matches(entry, value)).length])),
    [entries],
  );
  const shown = entries.filter((entry) => matches(entry, filter)).toReversed();
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div role="tablist" aria-label="Filter" className="flex shrink-0 gap-1 px-5 pt-1 pb-3">
        {filters.map(({ value, name }) => (
          <button
            key={value}
            type="button"
            role="tab"
            aria-selected={filter === value}
            onClick={() => setFilter(value)}
            className="press flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted aria-selected:bg-muted aria-selected:text-foreground"
          >
            {name}
            <span className="tabular-nums opacity-60">{counts[value]}</span>
          </button>
        ))}
      </div>
      {shown.length ? (
        <ol className="min-h-0 flex-1 overflow-y-auto px-3 pb-6">
          {shown.map((entry) => (
            <li
              key={entry.id}
              className="grid grid-cols-[4.5rem_1rem_1rem_1fr] items-start gap-x-2.5 rounded-md px-2 py-1.5 text-[13px] transition-colors hover:bg-muted/50"
            >
              <time className="pt-px text-xs text-muted-foreground tabular-nums" dateTime={entry.createdAt}>
                {time(entry.createdAt)}
              </time>
              <span className="grid h-5 place-items-center">
                <Icon entry={entry} />
              </span>
              <span className="grid h-5 place-items-center">
                <AgentLogo name={entry.author} className="size-3.5" />
              </span>
              <span
                className={`line-clamp-2 leading-5 [overflow-wrap:anywhere] ${problem(entry) ? "text-destructive" : entry.kind === "step" ? "text-muted-foreground" : ""}`}
                title={entry.text.length > 160 ? entry.text : undefined}
              >
                {describe(entry)}
              </span>
            </li>
          ))}
        </ol>
      ) : (
        <p className="px-5 text-sm text-muted-foreground">Nothing here yet.</p>
      )}
    </div>
  );
}
