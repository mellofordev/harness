import { agentNames, type AgentStatus, type Entry, type Task, type Thread } from "@harness/contracts";
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from "@/components/ui/message-scroller";
import { Circle, CircleCheck } from "lucide-react";
import { useState } from "react";
import { AgentLogo } from "@/components/agent-logo";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useHarnesses } from "@/lib/api";
import { stateLabels, time } from "@/lib/format";

const stateTone: Record<AgentStatus["state"], string> = {
  idle: "bg-muted-foreground/50",
  starting: "bg-(--running) animate-pulse",
  working: "bg-(--running) animate-pulse",
  waiting: "bg-(--lane-0)",
  error: "bg-destructive",
};

function overall(agents: AgentStatus[]): AgentStatus["state"] {
  for (const state of ["error", "working", "starting", "waiting"] as const) {
    if (agents.some((agent) => agent.state === state)) return state;
  }
  return "idle";
}

function HarnessMark({ name }: { name: string }) {
  return agentNames.some((agent) => agent === name) ? (
    <AgentLogo name={name} className="size-3.5" />
  ) : (
    <span className="grid size-3.5 place-items-center rounded-full bg-foreground/10 text-[9px] font-semibold">{name[0]}</span>
  );
}

function Agents({ agents, lead }: { agents: AgentStatus[]; lead: string | null }) {
  const harnesses = useHarnesses();
  const state = overall(agents);
  const others = (harnesses.data ?? []).filter(
    (harness) => harness.command && !agents.some((agent) => agent.name === harness.name),
  );
  return (
    <Popover>
      <PopoverTrigger
        aria-label={`Agents: ${stateLabels[state]}`}
        className="press flex items-center gap-2 rounded-full py-1 pr-2 pl-1 outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span className="flex -space-x-1.5">
          {agents.map(({ name }) => (
            <span key={name} className="grid size-6 place-items-center rounded-full bg-(--panel) ring-2 ring-(--panel)">
              <span className="grid size-6 place-items-center rounded-full bg-muted">
                <HarnessMark name={name} />
              </span>
            </span>
          ))}
        </span>
        <i className={`size-1.5 rounded-full ${stateTone[state]}`} />
      </PopoverTrigger>
      <PopoverContent align="end" className="w-72 p-1.5">
        <p className="px-2.5 pt-1.5 pb-1 text-xs text-muted-foreground">In this thread</p>
        <ul>
          {agents.map(({ name, state, error }) => (
            <li key={name} className="grid gap-0.5 rounded-lg px-2.5 py-2">
              <span className="flex items-center gap-2.5 text-[13px]">
                <HarnessMark name={name} />
                <span className="truncate">{name}</span>
                {name === lead && (
                  <span className="rounded-md bg-foreground/8 px-1.5 py-0.5 text-[11px] leading-none text-muted-foreground">Lead</span>
                )}
                <span className={`ml-auto flex shrink-0 items-center gap-1.5 text-xs ${state === "error" ? "text-destructive" : "text-muted-foreground"}`}>
                  <i className={`size-1.5 rounded-full ${stateTone[state]}`} />
                  {stateLabels[state]}
                </span>
              </span>
              {error && <span className="pl-6 text-xs text-muted-foreground">{error}</span>}
            </li>
          ))}
        </ul>
        {others.length > 0 && (
          <>
            <p className="mt-1 border-t px-2.5 pt-2.5 pb-1 text-xs text-muted-foreground">Also on this machine</p>
            <ul>
              {others.map((harness) => (
                <li key={harness.name} className="flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-[13px]">
                  <HarnessMark name={harness.name} />
                  <span className="truncate">{harness.name}</span>
                  <span className="ml-auto shrink-0 text-xs text-muted-foreground">
                    {harness.supported ? "Available" : "Not supported yet"}
                  </span>
                </li>
              ))}
            </ul>
          </>
        )}
      </PopoverContent>
    </Popover>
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
          {done ? <CircleCheck className="size-3.5 shrink-0" /> : <Circle className="size-3.5 shrink-0" />}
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
const groupWindow = 5 * 60_000;

function PostText({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const long = text.length > longPost;
  return (
    <>
      <p
        className={`leading-relaxed whitespace-pre-wrap text-foreground/90 [overflow-wrap:anywhere] ${long && !open ? "line-clamp-6" : ""}`}
      >
        {text}
      </p>
      {long && (
        <button
          type="button"
          aria-expanded={open}
          className="press mt-0.5 rounded text-xs text-(--send) outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
          onClick={() => setOpen(!open)}
        >
          {open ? "Show less" : "Show more"}
        </button>
      )}
    </>
  );
}

function Post({ entry, tasks, continued }: { entry: Entry; tasks: Task[]; continued: boolean }) {
  const task = tasks.find(({ id }) => id === entry.task?.id);
  return (
    <article
      className={`group/post grid grid-cols-[2rem_1fr] gap-x-2.5 px-4 text-[13px] transition-colors duration-150 hover:bg-muted/50 ${
        continued ? "py-0.5" : "mt-1.5 pt-1.5 pb-0.5 first:mt-0"
      }`}
    >
      {continued ? (
        <time
          className="pt-0.5 text-right text-[10px] leading-5 text-muted-foreground tabular-nums opacity-0 transition-opacity duration-150 group-hover/post:opacity-100"
          dateTime={entry.createdAt}
        >
          {time(entry.createdAt).replace(/\s?[AP]M$/i, "")}
        </time>
      ) : (
        <span className="mt-0.5 grid size-8 place-items-center rounded-lg bg-muted">
          <AgentLogo name={entry.author} className="size-4" />
        </span>
      )}
      <div className="min-w-0">
        {!continued && (
          <header className="flex items-baseline gap-1.5">
            <span className="font-semibold">{entry.author}</span>
            {entry.to && (
              <span className="truncate rounded bg-(--send)/10 px-1 text-xs text-(--send)">@{entry.to}</span>
            )}
            <time className="shrink-0 text-[11px] text-muted-foreground tabular-nums" dateTime={entry.createdAt}>
              {time(entry.createdAt)}
            </time>
          </header>
        )}
        <PostText text={entry.text} />
        {task && (
          <p className="mt-1 inline-flex max-w-full items-center gap-1.5 rounded-md border px-1.5 py-0.5 text-xs text-muted-foreground">
            {entry.task?.done ? <CircleCheck className="size-3.5 shrink-0" /> : <Circle className="size-3.5 shrink-0" />}
            <span className="sr-only">{entry.task?.done ? "Finished" : "Task"}</span>
            <span className="truncate">{task.title}</span>
          </p>
        )}
      </div>
    </article>
  );
}

function Item({ entry, tasks, previous }: { entry: Entry; tasks: Task[]; previous: Entry | undefined }) {
  if (entry.kind === "board") {
    const continued =
      previous?.kind === "board" &&
      previous.author === entry.author &&
      previous.to === entry.to &&
      Date.parse(entry.createdAt) - Date.parse(previous.createdAt) < groupWindow;
    return <Post entry={entry} tasks={tasks} continued={continued} />;
  }
  if (entry.kind === "notice") {
    return (
      <p className="px-4 py-2 pl-[3.625rem] text-xs text-muted-foreground">
        {entry.author} {entry.text}
      </p>
    );
  }
  return (
    <details className="mx-4 my-2 rounded-lg border px-3 py-2 text-[13px] text-muted-foreground">
      <summary className="cursor-pointer">{entry.author} summed up older messages</summary>
      <p className="mt-2 whitespace-pre-wrap [overflow-wrap:anywhere]">{entry.text}</p>
    </details>
  );
}

const boardKinds: Entry["kind"][] = ["board", "notice", "checkpoint"];

export function Board({ entries, thread }: { entries: Entry[]; thread: Thread }) {
  const posts = entries.filter((entry) => boardKinds.includes(entry.kind) && entry.author !== "You");
  return (
    <section className="flex h-full min-h-0 flex-col" aria-label="Message board">
      <header className="flex h-12 shrink-0 items-center justify-between pr-2 pl-4 text-[13px] text-muted-foreground">
        <h2>Message board</h2>
        {thread.agents.length > 0 && <Agents agents={thread.agents} lead={thread.lead} />}
      </header>
      <Tasks tasks={thread.tasks} />
      {posts.some((entry) => entry.kind === "board") ? (
        <MessageScrollerProvider autoScroll defaultScrollPosition="end">
          <MessageScroller className="flex-1 border-t">
            <MessageScrollerViewport aria-label="Board posts" className="outline-none">
              <MessageScrollerContent className="gap-0 py-2">
                {posts.map((entry, index) => (
                  <MessageScrollerItem messageId={String(entry.id)} key={entry.id}>
                    <Item entry={entry} tasks={thread.tasks} previous={posts[index - 1]} />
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
