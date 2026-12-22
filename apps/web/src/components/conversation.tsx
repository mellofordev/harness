import type { Entry } from "@harness/contracts";
import { ChevronRight } from "lucide-react";
import { useState } from "react";
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from "@/components/ui/message-scroller";
import { time } from "@/lib/format";
import { AgentLogo } from "./agent-logo";
import { Markdown } from "./markdown";

const previewSize = 4;

function Work({ steps, active }: { steps: Entry[]; active: boolean }) {
  const [open, setOpen] = useState(false);
  const shown = open ? steps : active ? steps.slice(-previewSize) : [];
  return (
    <section className="py-2 text-[13px] text-muted-foreground" aria-label="Agent activity">
      <button
        type="button"
        aria-expanded={open}
        className="flex items-center gap-1 rounded outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        onClick={() => setOpen(!open)}
      >
        {steps.length} {steps.length === 1 ? "step" : "steps"}
        <ChevronRight className={`size-3.5 transition-transform ${open ? "rotate-90" : ""}`} />
      </button>
      {shown.length > 0 && (
        <ol className="mt-1.5 grid gap-1">
          {shown.map((step) => (
            <li key={step.id} className="flex gap-2.5" title={step.author}>
              <span className="mt-[3px]">
                <AgentLogo name={step.author} className="size-3.5" />
              </span>
              <span
                className={`min-w-0 ${open ? "whitespace-pre-wrap [overflow-wrap:anywhere]" : "truncate"}`}
              >
                {step.text}
              </span>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

function Item({ entry }: { entry: Entry }) {
  if (entry.kind === "notice") {
    return (
      <p className="py-2 text-[13px] text-muted-foreground">
        {entry.author} {entry.text}
      </p>
    );
  }
  if (entry.author === "You") {
    return (
      <div className="ml-auto w-fit max-w-[80%] rounded-2xl bg-muted px-4 py-2.5 text-[15px] leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]">
        {entry.text}
      </div>
    );
  }
  return (
    <article className="py-2">
      <header className="mb-2 flex items-center gap-2 text-[13px]">
        <AgentLogo name={entry.author} />
        <span className="font-medium">{entry.author}</span>
        <time className="text-xs text-muted-foreground" dateTime={entry.createdAt}>
          {time(entry.createdAt)}
        </time>
      </header>
      <Markdown>{entry.text}</Markdown>
    </article>
  );
}

function group(entries: Entry[]) {
  const groups: (Entry | Entry[])[] = [];
  for (const entry of entries) {
    if (entry.kind === "board" || entry.kind === "checkpoint") continue;
    const last = groups.at(-1);
    if (entry.kind !== "step") groups.push(entry);
    else if (Array.isArray(last)) last.push(entry);
    else groups.push([entry]);
  }
  return groups;
}

export function Conversation({ entries, running }: { entries: Entry[]; running: boolean }) {
  const groups = group(entries);
  return (
    <MessageScrollerProvider autoScroll defaultScrollPosition="end">
      <MessageScroller className="flex-1">
        <MessageScrollerViewport aria-label="Conversation" className="outline-none">
          <MessageScrollerContent className="column gap-3 py-8">
            {groups.map((item, index) => {
              const id = String(Array.isArray(item) ? item[0]!.id : item.id);
              return (
                <MessageScrollerItem messageId={id} key={id}>
                  {Array.isArray(item) ? (
                    <Work steps={item} active={running && index === groups.length - 1} />
                  ) : (
                    <Item entry={item} />
                  )}
                </MessageScrollerItem>
              );
            })}
            {running && <p className="shimmer w-fit text-[13px] text-muted-foreground">Working…</p>}
          </MessageScrollerContent>
        </MessageScrollerViewport>
        <MessageScrollerButton className="rounded-full" />
      </MessageScroller>
    </MessageScrollerProvider>
  );
}
