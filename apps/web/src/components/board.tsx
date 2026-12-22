import type { AgentStatus, Entry } from "@harness/contracts";
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from "@/components/ui/message-scroller";
import { authorColor, stateLabels, time } from "@/lib/format";
import { Markdown } from "./markdown";

function Agents({ agents, lead }: { agents: AgentStatus[]; lead: string | null }) {
  return (
    <ul className="grid gap-1.5 border-b px-4 pb-3 text-[13px]">
      {agents.map(({ name, state, error }) => (
        <li key={name}>
          <span className="flex items-center gap-2">
            <span className={authorColor(name)}>{name}</span>
            {name === lead && <span className="text-muted-foreground">Lead</span>}
            <span
              className={`ml-auto flex items-center gap-1.5 ${state === "error" ? "text-destructive" : "text-muted-foreground"}`}
            >
              {(state === "working" || state === "starting") && (
                <i className="size-1.5 animate-pulse rounded-full bg-(--running)" />
              )}
              {stateLabels[state]}
            </span>
          </span>
          {error && <p className="mt-0.5 text-xs text-muted-foreground">{error}</p>}
        </li>
      ))}
    </ul>
  );
}

export function Board({
  entries,
  agents,
  lead,
}: {
  entries: Entry[];
  agents: AgentStatus[];
  lead: string | null;
}) {
  const posts = entries.filter((entry) => entry.kind === "board" || entry.kind === "notice");
  return (
    <section className="flex h-full min-h-0 flex-col" aria-label="Message board">
      <header className="flex h-13 shrink-0 items-center gap-2 px-4 text-sm font-medium">
        Message board
        <span className="text-xs font-normal text-muted-foreground">Read-only</span>
      </header>
      <Agents agents={agents} lead={lead} />
      {posts.some((entry) => entry.kind === "board") ? (
        <MessageScrollerProvider autoScroll defaultScrollPosition="end">
          <MessageScroller className="flex-1">
            <MessageScrollerViewport aria-label="Board posts">
              <MessageScrollerContent className="gap-4 px-4 py-4">
                {posts.map((entry) => (
                  <MessageScrollerItem messageId={String(entry.id)} key={entry.id}>
                    {entry.kind === "notice" ? (
                      <p className="text-xs text-muted-foreground">
                        {entry.author} {entry.text}
                      </p>
                    ) : (
                      <article className="text-[13.5px]">
                        <header className="mb-0.5 flex items-baseline gap-2">
                          <span className={`font-medium ${authorColor(entry.author)}`}>{entry.author}</span>
                          <time className="text-xs text-muted-foreground" dateTime={entry.createdAt}>
                            {time(entry.createdAt)}
                          </time>
                        </header>
                        <Markdown>{entry.text}</Markdown>
                      </article>
                    )}
                  </MessageScrollerItem>
                ))}
              </MessageScrollerContent>
            </MessageScrollerViewport>
            <MessageScrollerButton className="rounded-full" />
          </MessageScroller>
        </MessageScrollerProvider>
      ) : (
        <p className="px-4 py-4 text-[13px] text-balance text-muted-foreground">
          No posts yet. When the agents share work or ask each other for something, you’ll see it here.
        </p>
      )}
    </section>
  );
}
