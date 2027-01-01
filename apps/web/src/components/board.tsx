import type { Message, Session } from "@harness/contracts";
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from "@/components/ui/message-scroller";
import { useState } from "react";
import { AgentLogo } from "@/components/agent-logo";
import { Agents } from "@/components/agents";
import { Markdown } from "@/components/markdown";
import { pathTo } from "@/lib/api";
import { time } from "@/lib/format";

const longPost = 480;
const groupWindow = 5 * 60_000;

function PostText({ text, markdown }: { text: string; markdown: boolean }) {
  const [open, setOpen] = useState(false);
  const long = text.length > longPost;
  return (
    <>
      <div className={long && !open ? "max-h-36 overflow-hidden mask-b-from-60%" : ""}>
        {markdown ? (
          <div className="[&_.markdown]:text-[13px]!">
            <Markdown>{text}</Markdown>
          </div>
        ) : (
          <p className="leading-relaxed whitespace-pre-wrap text-foreground/90 [overflow-wrap:anywhere]">{text}</p>
        )}
      </div>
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

function Post({ message, source, continued }: { message: Message; source: string; continued: boolean }) {
  return (
    <article
      className={`group/post grid grid-cols-[2rem_1fr] gap-x-2.5 px-4 text-[13px] transition-colors duration-150 hover:bg-muted/50 ${
        continued ? "py-0.5" : "mt-1.5 pt-1.5 pb-0.5 first:mt-0"
      }`}
    >
      {continued ? (
        <time
          className="pt-0.5 text-right text-[10px] leading-5 text-muted-foreground tabular-nums opacity-0 transition-opacity duration-150 group-hover/post:opacity-100"
          dateTime={message.createdAt}
        >
          {time(message.createdAt).replace(/\s?[AP]M$/i, "")}
        </time>
      ) : (
        <span className="mt-0.5 grid size-8 place-items-center rounded-lg bg-muted">
          <AgentLogo name={message.author} className="size-4" />
        </span>
      )}
      <div className="min-w-0">
        {!continued && (
          <header className="flex items-baseline gap-1.5">
            <span className="shrink-0 font-semibold">{message.author}</span>
            {message.fromSession !== null && (
              <a
                href={pathTo(message.fromSession)}
                className="min-w-0 truncate rounded text-xs text-muted-foreground outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring"
              >
                in {source}
              </a>
            )}
            {message.to && (
              <span className="truncate rounded bg-(--send)/10 px-1 text-xs text-(--send)">@{message.to}</span>
            )}
            <time className="shrink-0 text-[11px] text-muted-foreground tabular-nums" dateTime={message.createdAt}>
              {time(message.createdAt)}
            </time>
          </header>
        )}
        <PostText text={message.text} markdown={message.fromSession !== null} />
      </div>
    </article>
  );
}

function Item({ message, sessions, previous }: { message: Message; sessions: Session[]; previous: Message | undefined }) {
  if (message.kind === "board") {
    const continued =
      previous?.kind === "board" &&
      previous.author === message.author &&
      previous.to === message.to &&
      previous.fromSession === message.fromSession &&
      Date.parse(message.createdAt) - Date.parse(previous.createdAt) < groupWindow;
    const source = sessions.find(({ id }) => id === message.fromSession)?.title ?? `session ${message.fromSession}`;
    return <Post message={message} source={source} continued={continued} />;
  }
  if (message.kind === "notice") {
    return (
      <p className="px-4 py-2 pl-[3.625rem] text-xs text-muted-foreground">
        {message.author} {message.text}
      </p>
    );
  }
  return (
    <details className="mx-4 my-2 rounded-lg border px-3 py-2 text-[13px] text-muted-foreground">
      <summary className="cursor-pointer">{message.author} summed up older messages</summary>
      <p className="mt-2 whitespace-pre-wrap [overflow-wrap:anywhere]">{message.text}</p>
    </details>
  );
}

const boardKinds: Message["kind"][] = ["board", "notice", "checkpoint"];

export function Board({ messages, session, sessions }: { messages: Message[]; session: Session; sessions: Session[] }) {
  const posts = messages.filter((message) => boardKinds.includes(message.kind) && message.author !== "You");
  return (
    <section className="flex h-full min-h-0 flex-col" aria-label="Message board">
      <header className="flex h-12 shrink-0 items-center justify-between pr-2 pl-4 max-lg:pr-12 text-[13px] text-muted-foreground">
        <h2>Message board</h2>
        <Agents session={session} />
      </header>
      {posts.some((message) => message.kind === "board") ? (
        <MessageScrollerProvider autoScroll defaultScrollPosition="end">
          <MessageScroller className="flex-1 border-t">
            <MessageScrollerViewport aria-label="Board posts" className="outline-none">
              <MessageScrollerContent className="gap-0 py-2">
                {posts.map((message, index) => (
                  <MessageScrollerItem messageId={String(message.id)} key={message.id}>
                    <Item message={message} sessions={sessions} previous={posts[index - 1]} />
                  </MessageScrollerItem>
                ))}
              </MessageScrollerContent>
            </MessageScrollerViewport>
            <MessageScrollerButton className="rounded-full" />
          </MessageScroller>
        </MessageScrollerProvider>
      ) : (
        <p className="border-t px-4 py-4 text-[13px] leading-relaxed text-balance text-muted-foreground">
          Nothing yet. This is where the agents share results, failed attempts and objections.
        </p>
      )}
    </section>
  );
}
