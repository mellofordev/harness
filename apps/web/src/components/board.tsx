import type { AgentStatus, Entry, Task, Thread } from "@harness/contracts";
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from "@/components/ui/message-scroller";
import { Circle, CircleCheck, PanelRight } from "lucide-react";
import { useState } from "react";
import { AgentLogo } from "@/components/agent-logo";
import { Action } from "@/components/controls";
import { stateLabels, time } from "@/lib/format";

function Agents({ agents, lead }: { agents: AgentStatus[]; lead: string | null }) {
  return (
    <ul className="grid gap-2.5 px-4 pb-4 text-[13px]">
      {agents.map(({ name, state, error }) => (
        <li key={name}>
          <span className="flex items-center gap-2.5">
            <AgentLogo name={name} />
            {name}
            {name === lead && (
              <span className="rounded-md bg-foreground/8 px-1.5 py-0.5 text-[11px] leading-none text-muted-foreground">
                Lead
              </span>
            )}
            <span
              className={`ml-auto flex items-center gap-1.5 ${state === "error" ? "text-destructive" : "text-muted-foreground"}`}
            >
              {(state === "working" || state === "starting") && (
                <i className="size-1.5 animate-pulse rounded-full bg-(--running)" />
              )}
              {stateLabels[state]}
            </span>
          </span>
          {error && <p className="mt-1 pl-6.5 text-xs text-muted-foreground">{error}</p>}
        </li>
      ))}
    </ul>
  );
}

function Tasks({ tasks }: { tasks: Task[] }) {
  if (!tasks.length) return null;
  return (
    <ul className="grid max-h-48 gap-2 overflow-y-auto border-t px-4 py-3.5 text-[13px]" aria-label="Tasks">
      {tasks.map(({ id, title, owner, files, done }) => (
        <li
          key={id}
          className={`flex items-center gap-2.5 ${done ? "text-muted-foreground" : ""}`}
          title={files.join("\n") || undefined}
        >
          {done ? <CircleCheck className="size-4 shrink-0" /> : <Circle className="size-4 shrink-0" />}
          <span className="min-w-0 flex-1 truncate">{title}</span>
          <span className="sr-only">
            {owner}, {done ? "done" : "open"}
          </span>
          <AgentLogo name={owner} className="size-3.5" />
        </li>
      ))}
    </ul>
  );
}

const longPost = 480;

function PostText({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const long = text.length > longPost;
  return (
    <>
      <p
        className={`leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere] ${long && !open ? "line-clamp-6" : ""}`}
      >
        {text}
      </p>
      {long && (
        <button
          type="button"
          aria-expanded={open}
          className="mt-1 rounded text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          onClick={() => setOpen(!open)}
        >
          {open ? "Show less" : "Show more"}
        </button>
      )}
    </>
  );
}

function Post({ entry, tasks }: { entry: Entry; tasks: Task[] }) {
  const task = tasks.find(({ id }) => id === entry.task?.id);
  return (
    <article className="text-[13px]">
      <header className="mb-1.5 flex items-center gap-2">
        <AgentLogo name={entry.author} />
        <span className="font-medium">{entry.author}</span>
        {entry.to && <span className="truncate text-muted-foreground">to {entry.to}</span>}
        <time className="ml-auto shrink-0 text-xs text-muted-foreground" dateTime={entry.createdAt}>
          {time(entry.createdAt)}
        </time>
      </header>
      <PostText text={entry.text} />
      {task && (
        <p className="mt-1.5 flex items-center gap-1.5 text-xs text-muted-foreground">
          {entry.task?.done ? <CircleCheck className="size-3.5" /> : <Circle className="size-3.5" />}
          <span className="sr-only">{entry.task?.done ? "Finished" : "Task"}</span>
          <span className="truncate">{task.title}</span>
        </p>
      )}
    </article>
  );
}

function Item({ entry, tasks }: { entry: Entry; tasks: Task[] }) {
  if (entry.kind === "board") return <Post entry={entry} tasks={tasks} />;
  if (entry.kind === "notice") {
    return (
      <p className="text-xs text-muted-foreground">
        {entry.author} {entry.text}
      </p>
    );
  }
  return (
    <details className="rounded-lg border px-3 py-2 text-[13px] text-muted-foreground">
      <summary className="cursor-pointer">{entry.author} summed up older messages</summary>
      <p className="mt-2 whitespace-pre-wrap [overflow-wrap:anywhere]">{entry.text}</p>
    </details>
  );
}

const boardKinds: Entry["kind"][] = ["board", "notice", "checkpoint"];

export function Board({
  entries,
  thread,
  onClose,
}: {
  entries: Entry[];
  thread: Thread;
  onClose?: () => void;
}) {
  const posts = entries.filter((entry) => boardKinds.includes(entry.kind) && entry.author !== "You");
  return (
    <section className="flex h-full min-h-0 flex-col" aria-label="Message board">
      <header className="flex h-12 shrink-0 items-center justify-between pr-2 pl-4 text-[13px] text-muted-foreground">
        <h2>Message board</h2>
        {onClose && (
          <Action label="Hide message board" onClick={onClose}>
            <PanelRight />
          </Action>
        )}
      </header>
      <Agents agents={thread.agents} lead={thread.lead} />
      <Tasks tasks={thread.tasks} />
      {posts.some((entry) => entry.kind === "board") ? (
        <MessageScrollerProvider autoScroll defaultScrollPosition="end">
          <MessageScroller className="flex-1 border-t">
            <MessageScrollerViewport aria-label="Board posts" className="outline-none">
              <MessageScrollerContent className="gap-6 px-4 py-4">
                {posts.map((entry) => (
                  <MessageScrollerItem messageId={String(entry.id)} key={entry.id}>
                    <Item entry={entry} tasks={thread.tasks} />
                  </MessageScrollerItem>
                ))}
              </MessageScrollerContent>
            </MessageScrollerViewport>
            <MessageScrollerButton className="rounded-full" />
          </MessageScroller>
        </MessageScrollerProvider>
      ) : (
        <p className="border-t px-4 py-4 text-[13px] leading-relaxed text-balance text-muted-foreground">
          No posts yet. When the agents share work or ask each other for something, you’ll see it here.
        </p>
      )}
    </section>
  );
}
