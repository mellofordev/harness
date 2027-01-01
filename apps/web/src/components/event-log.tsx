import type { Message } from "@harness/contracts";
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

const problem = (message: Message) =>
  (message.kind === "step" && message.text.startsWith("Failed: ")) ||
  (message.kind === "notice" && /stopped|failed|turn limit|restarted/.test(message.text));

function matches(message: Message, filter: Filter) {
  if (filter === "all") return true;
  if (filter === "problems") return problem(message);
  if (filter === "work") return message.kind === "step";
  return message.kind === "chat" || message.kind === "board";
}

function Icon({ message }: { message: Message }) {
  if (problem(message)) return <CircleAlert className="size-3.5 text-destructive" />;
  if (message.kind === "step") return <TerminalSquare className="size-3.5 text-muted-foreground" />;
  if (message.kind === "checkpoint") return <Milestone className="size-3.5 text-muted-foreground" />;
  if (message.kind === "notice") return <FileText className="size-3.5 text-muted-foreground" />;
  return <MessageSquare className="size-3.5 text-muted-foreground" />;
}

function describe(message: Message) {
  if (message.kind === "notice") return `${message.author} ${message.text}`;
  if (message.kind === "checkpoint") return `Checkpoint: ${message.text}`;
  const text = message.kind === "step" && message.text.startsWith("Failed: ") ? message.text.slice(8) : message.text;
  const to = message.to ? ` → ${message.to}` : message.fromSession ? ` (from session ${message.fromSession})` : "";
  return message.kind === "step" ? text : `${message.author}${to}: ${text}`;
}

export function EventLog({ messages }: { messages: Message[] }) {
  const [filter, setFilter] = useState<Filter>("all");
  const counts = useMemo(
    () => Object.fromEntries(filters.map(({ value }) => [value, messages.filter((message) => matches(message, value)).length])),
    [messages],
  );
  const shown = messages.filter((message) => matches(message, filter)).toReversed();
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
          {shown.map((message) => (
            <li
              key={message.id}
              className="grid grid-cols-[4.5rem_1rem_1rem_1fr] items-start gap-x-2.5 rounded-md px-2 py-1.5 text-[13px] transition-colors hover:bg-muted/50"
            >
              <time className="pt-px text-xs text-muted-foreground tabular-nums" dateTime={message.createdAt}>
                {time(message.createdAt)}
              </time>
              <span className="grid h-5 place-items-center">
                <Icon message={message} />
              </span>
              <span className="grid h-5 place-items-center">
                <AgentLogo name={message.author} className="size-3.5" />
              </span>
              <span
                className={`line-clamp-2 leading-5 [overflow-wrap:anywhere] ${problem(message) ? "text-destructive" : message.kind === "step" ? "text-muted-foreground" : ""}`}
                title={message.text.length > 160 ? message.text : undefined}
              >
                {describe(message)}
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
