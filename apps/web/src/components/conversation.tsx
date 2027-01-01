import type { Message, Session } from "@harness/contracts";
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
import { SessionCard } from "./session-card";

const previewSize = 4;

function Work({ steps, active }: { steps: Message[]; active: boolean }) {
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

function Item({ message }: { message: Message }) {
  if (message.kind === "notice") {
    return (
      <p className="py-2 text-[13px] text-muted-foreground">
        {message.author} {message.text}
      </p>
    );
  }
  if (message.author === "You") {
    return (
      <div className="ml-auto grid w-fit max-w-[80%] justify-items-end gap-1">
        {message.fromSession !== null && <span className="text-xs text-muted-foreground">In the session this was opened from</span>}
        <div className="rounded-2xl bg-muted px-4 py-2.5 text-[15px] leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]">
          {message.text}
        </div>
      </div>
    );
  }
  return (
    <article className="py-2">
      <header className="mb-2 flex items-center gap-2 text-[13px]">
        <AgentLogo name={message.author} />
        <span className="font-medium">{message.author}</span>
        {message.fromSession !== null && <span className="text-xs text-muted-foreground">opened this session</span>}
        <time className="text-xs text-muted-foreground" dateTime={message.createdAt}>
          {time(message.createdAt)}
        </time>
      </header>
      <Markdown>{message.text}</Markdown>
    </article>
  );
}

type Part = Message | Message[] | Session;

// Messages with the sessions opened along the way, in the order they happened.
function partsOf(messages: Message[], opened: Session[]) {
  const parts: Part[] = [];
  const pending = [...opened];
  for (const message of messages) {
    while (pending.length && pending[0]!.createdAt < message.createdAt) parts.push(pending.shift()!);
    if (message.kind === "board" || message.kind === "checkpoint") continue;
    const last = parts.at(-1);
    if (message.kind !== "step") parts.push(message);
    else if (Array.isArray(last)) last.push(message);
    else parts.push([message]);
  }
  return [...parts, ...pending];
}

export function Conversation({ messages, opened, status }: { messages: Message[]; opened: Session[]; status: Session["status"] }) {
  const parts = partsOf(messages, opened);
  const running = status === "working";
  return (
    <MessageScrollerProvider autoScroll defaultScrollPosition="end">
      <MessageScroller className="flex-1">
        <MessageScrollerViewport aria-label="Conversation" className="outline-none">
          <MessageScrollerContent className="column gap-3 py-8">
            {parts.map((part, index) => {
              const id = Array.isArray(part) ? `${part[0]!.id}` : "status" in part ? `session-${part.id}` : `${part.id}`;
              return (
                <MessageScrollerItem messageId={id} key={id}>
                  {Array.isArray(part) ? (
                    <Work steps={part} active={running && index === parts.length - 1} />
                  ) : "status" in part ? (
                    <SessionCard session={part} />
                  ) : (
                    <Item message={part} />
                  )}
                </MessageScrollerItem>
              );
            })}
            {(running || status === "waiting") && (
              <p className="shimmer w-fit text-[13px] text-muted-foreground">
                {running ? "Working…" : "Waiting for the sessions opened from here…"}
              </p>
            )}
          </MessageScrollerContent>
        </MessageScrollerViewport>
        <MessageScrollerButton className="rounded-full" />
      </MessageScroller>
    </MessageScrollerProvider>
  );
}
