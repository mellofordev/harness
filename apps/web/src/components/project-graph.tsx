import type { Entry, GitCommit, GitLane, ProjectView, Session, Thread } from "@harness/contracts";
import { ChevronRight, TriangleAlert } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { AgentLogo } from "@/components/agent-logo";
import { Markdown } from "@/components/markdown";
import { useProjectView } from "@/lib/api";
import { ago, folderName, time } from "@/lib/format";

const itemLimit = 120;
const track = 14;
const inset = 11;
const dotY = 20;
const rowHeight = 40;

type Lane = { key: string; branch: string | null; path: string | null; git: GitLane | null };
type Item =
  | { kind: "commit"; key: string; lane: number; at: number; commit: GitCommit }
  | { kind: "entry"; key: string; lane: number; at: number; entry: Entry };
type Span = { top: number; bottom: number; live: boolean; mergedAt: number | null; forkAt: number | null; open: boolean };
type Link = { from: number; to: number; row: number; kind: "fork" | "merge" };

function layout(view: ProjectView, threads: Thread[]) {
  const lanes: Lane[] = (view.git?.lanes ?? []).map((git, index) => ({
    key: `lane-${index}`,
    branch: git.branch,
    path: git.path,
    git,
  }));
  const laneOfPath = new Map(lanes.flatMap((lane, index) => (lane.path ? [[lane.path, index] as const] : [])));
  const pathOfThread = new Map(threads.map((thread) => [thread.id, thread.lane]));
  const laneFor = (path: string | null | undefined) => {
    const key = path ?? "unplaced";
    let index = laneOfPath.get(key);
    if (index === undefined) {
      index = lanes.push({ key: `path-${key}`, branch: null, path: path ?? null, git: null }) - 1;
      laneOfPath.set(key, index);
    }
    return index;
  };

  const items: Item[] = [
    ...(view.git?.commits ?? []).map((commit): Item => ({
      kind: "commit",
      key: commit.sha,
      lane: commit.lane,
      at: Date.parse(commit.date),
      commit,
    })),
    ...view.entries
      .filter((entry) => entry.kind !== "notice" && entry.kind !== "step")
      .map((entry): Item => ({
        kind: "entry",
        key: `entry-${entry.id}`,
        lane: laneFor(pathOfThread.get(entry.threadId)),
        at: Date.parse(entry.createdAt),
        entry,
      })),
  ]
    .sort((a, b) => b.at - a.at)
    .slice(0, itemLimit);

  const rowOf = new Map(items.map((item, index) => [item.key, index]));
  const last = items.length - 1;
  const spans: (Span | null)[] = lanes.map((lane, index) => {
    const own = items.flatMap((item, row) => (item.lane === index ? [row] : []));
    if (!own.length) return null;
    const hasCommits = items.some((item) => item.lane === index && item.kind === "commit");
    const forkAt = lane.git?.fork ? (rowOf.get(lane.git.fork) ?? null) : null;
    const live = lane.git !== null && lane.path !== null;
    return {
      top: live ? 0 : own[0]!,
      bottom: forkAt ?? (hasCommits ? last : own.at(-1)!),
      live,
      mergedAt: null,
      forkAt,
      open: hasCommits && forkAt === null,
    };
  });

  const links: Link[] = [];
  spans.forEach((span, index) => {
    if (span?.forkAt != null) links.push({ from: index, to: items[span.forkAt]!.lane, row: span.forkAt, kind: "fork" });
  });
  items.forEach((item, row) => {
    if (item.kind !== "commit") return;
    for (const parent of item.commit.parents.slice(1)) {
      const at = rowOf.get(parent);
      if (at === undefined) continue;
      const source = items[at]!.lane;
      const span = spans[source];
      if (source === item.lane || !span) continue;
      if (row < span.top) {
        span.top = row;
        span.live = false;
        span.mergedAt = row;
      }
      links.push({ from: item.lane, to: source, row, kind: "merge" });
    }
  });

  const used = spans.flatMap((span, index) => (span ? [index] : []));
  const column = new Map(used.map((lane, index) => [lane, index]));
  return { lanes, items, spans, links, column, width: inset * 2 + Math.max(used.length - 1, 0) * track };
}

type Graph = ReturnType<typeof layout>;

const laneColor = (lane: number) => `var(--lane-${lane % 6})`;
const laneName = (lane: Lane | undefined, root: string) =>
  lane?.branch ?? (lane?.path ? (lane.path === root ? "main worktree" : folderName(lane.path)) : "Other threads");

function Gutter({ graph, row }: { graph: Graph; row: number }) {
  const item = graph.items[row]!;
  const x = (lane: number) => inset + (graph.column.get(lane) ?? 0) * track;
  const lines: { key: string; lane: number; y1: number | string; y2: number | string }[] = [];
  graph.spans.forEach((span, lane) => {
    if (!span || row < span.top || row > span.bottom) return;
    const above = row > span.top || (span.live && row === span.top);
    const below = row < span.bottom || (span.open && row === span.bottom);
    if (item.lane === lane) {
      if (above) lines.push({ key: `a${lane}`, lane, y1: 0, y2: dotY });
      if (below) lines.push({ key: `b${lane}`, lane, y1: dotY, y2: "100%" });
    } else if (span.mergedAt === row) {
      if (below) lines.push({ key: `m${lane}`, lane, y1: rowHeight, y2: "100%" });
    } else if (span.forkAt !== row && above && below) {
      lines.push({ key: `t${lane}`, lane, y1: 0, y2: "100%" });
    }
  });
  const curves = graph.links
    .filter((link) => link.row === row)
    .map((link) => {
      const from = x(link.from);
      const to = x(link.to);
      const d =
        link.kind === "fork"
          ? `M${from},0 C${from},${dotY * 0.6} ${to},${dotY * 0.4} ${to},${dotY}`
          : `M${from},${dotY} C${from},${rowHeight - 8} ${to},${dotY + 8} ${to},${rowHeight}`;
      return { key: `${link.kind}-${link.from}-${link.to}`, d, lane: link.kind === "fork" ? link.from : link.to };
    });
  const cx = x(item.lane);
  const color = laneColor(item.lane);
  return (
    <svg className="pointer-events-none absolute inset-y-0 left-0 overflow-visible" width={graph.width} height="100%" aria-hidden>
      {lines.map(({ key, lane, y1, y2 }) => (
        <line key={key} x1={x(lane)} x2={x(lane)} y1={y1} y2={y2} stroke={laneColor(lane)} strokeWidth={2} strokeOpacity={0.5} />
      ))}
      {curves.map(({ key, d, lane }) => (
        <path key={key} d={d} fill="none" stroke={laneColor(lane)} strokeWidth={2} strokeOpacity={0.5} />
      ))}
      {item.kind === "commit" ? (
        <circle cx={cx} cy={dotY} r={4.5} fill={color} stroke="var(--panel)" strokeWidth={2} />
      ) : item.entry.kind === "checkpoint" ? (
        <rect
          x={cx - 4}
          y={dotY - 4}
          width={8}
          height={8}
          transform={`rotate(45 ${cx} ${dotY})`}
          fill="var(--panel)"
          stroke={color}
          strokeWidth={2}
        />
      ) : (
        <circle cx={cx} cy={dotY} r={3.5} fill="var(--panel)" stroke={color} strokeWidth={2} />
      )}
    </svg>
  );
}

function Summary({ item }: { item: Item }) {
  if (item.kind === "commit") {
    const { subject, sha, author, date } = item.commit;
    return (
      <>
        <span className="min-w-0 flex-1 truncate">{subject}</span>
        <code className="shrink-0 font-mono text-xs text-muted-foreground">{sha.slice(0, 7)}</code>
        <span className="hidden w-28 shrink-0 truncate text-right text-xs text-muted-foreground @xl:block">{author}</span>
        <time className="w-8 shrink-0 text-right text-xs text-muted-foreground tabular-nums" dateTime={date}>
          {ago(date)}
        </time>
      </>
    );
  }
  const { entry } = item;
  const line = entry.text
    .replace(/\*\*|__|`/g, "")
    .replace(/(^|\n)\s*(#+|>|[-*])\s+/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  return (
    <>
      <span className="flex shrink-0 items-center gap-1.5">
        {entry.author === "You" ? (
          <span className="grid size-4 place-items-center rounded-full bg-foreground/10 text-[9px] font-semibold">Y</span>
        ) : (
          <AgentLogo name={entry.author} className="size-3.5" />
        )}
        <span className="font-medium">{entry.kind === "checkpoint" ? "Checkpoint" : entry.author}</span>
        {entry.to && <span className="text-muted-foreground">to {entry.to}</span>}
      </span>
      <span className="min-w-0 flex-1 truncate text-muted-foreground">{line}</span>
      <time className="w-8 shrink-0 text-right text-xs text-muted-foreground tabular-nums" dateTime={entry.createdAt}>
        {ago(entry.createdAt)}
      </time>
    </>
  );
}

function Details({ item, threads, where }: { item: Item; threads: Thread[]; where: string }) {
  if (item.kind === "commit") {
    const { sha, author, date, parents } = item.commit;
    return (
      <p className="text-xs leading-relaxed text-muted-foreground">
        <code className="font-mono">{sha}</code>
        <br />
        {author} committed on {where}, {new Date(date).toLocaleString()}
        {parents.length > 1 && " (merge)"}
      </p>
    );
  }
  const { entry } = item;
  const thread = threads.find(({ id }) => id === entry.threadId);
  return (
    <div className="grid gap-3">
      <div className="max-h-96 overflow-y-auto pr-2 [&_.markdown]:text-sm!">
        <Markdown>{entry.text}</Markdown>
      </div>
      <p className="text-xs text-muted-foreground">
        {time(entry.createdAt)} in{" "}
        <a className="text-foreground underline underline-offset-2" href={`#/${entry.threadId}`}>
          {thread?.title ?? `thread ${entry.threadId}`}
        </a>
        , {where}
      </p>
    </div>
  );
}

function Activity({ graph, threads, root }: { graph: Graph; threads: Thread[]; root: string }) {
  const [open, setOpen] = useState<string | null>(null);
  return (
    <ol className="@container overflow-hidden rounded-xl border bg-(--panel)">
      {graph.items.map((item, row) => {
        const expanded = open === item.key;
        const where = laneName(graph.lanes[item.lane], root);
        return (
          <li key={item.key} className="relative">
            <Gutter graph={graph} row={row} />
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() => setOpen(expanded ? null : item.key)}
              className="flex w-full items-center gap-3 pr-4 text-left text-[13px] hover:bg-foreground/4 focus-visible:bg-foreground/4 focus-visible:outline-none"
              style={{ height: rowHeight, paddingLeft: graph.width + 8 }}
            >
              <Summary item={item} />
              <ChevronRight
                className={`size-3.5 shrink-0 text-muted-foreground transition-transform ${expanded ? "rotate-90" : ""}`}
              />
            </button>
            {expanded && (
              <div className="pr-4 pb-4" style={{ paddingLeft: graph.width + 8 }}>
                <Details item={item} threads={threads} where={where} />
              </div>
            )}
          </li>
        );
      })}
    </ol>
  );
}

function LaneCard({
  lane,
  index,
  sessions,
  current,
  root,
}: {
  lane: Lane;
  index: number;
  sessions: Session[];
  current: boolean;
  root: string;
}) {
  const [showFiles, setShowFiles] = useState(false);
  const working = sessions.filter((session) => session.lane === lane.path && session.endedAt === null);
  const git = lane.git;
  const place = lane.path === null ? null : lane.path === root ? "main worktree" : folderName(lane.path);
  const changed = git?.changed ?? [];
  const idle = changed.length > 0 && working.length === 0;
  return (
    <li className="grid content-start gap-2 rounded-xl border bg-(--panel) px-4 py-3 text-[13px]">
      <div className="flex min-w-0 items-center gap-2">
        <i className="size-2 shrink-0 rounded-full" style={{ background: laneColor(index) }} />
        <span className="truncate font-medium" title={lane.path ?? undefined}>
          {laneName(lane, root)}
        </span>
        {current && (
          <span className="shrink-0 rounded-md bg-foreground/8 px-1.5 py-0.5 text-[11px] leading-none text-muted-foreground">
            This thread
          </span>
        )}
        <span className="ml-auto flex shrink-0 items-center gap-1.5">
          {working.map((session) => (
            <span key={session.id} className="relative" title={`${session.agent} is working here`}>
              <AgentLogo name={session.agent} className="size-3.5" />
              <i className="absolute -top-0.5 -right-0.5 size-1.5 animate-pulse rounded-full bg-(--running)" />
            </span>
          ))}
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pl-4 text-xs text-muted-foreground tabular-nums">
        {git ? (
          <>
            {lane.branch && place && <span className="truncate">{place}</span>}
            {git.base ? (
              <span>Base branch</span>
            ) : (
              <span title={`${git.ahead} commits ahead of and ${git.behind} behind the base branch`}>
                {git.ahead} ahead · {git.behind} behind
              </span>
            )}
            {changed.length > 0 ? (
              <button
                type="button"
                aria-expanded={showFiles}
                onClick={() => setShowFiles(!showFiles)}
                className={`underline-offset-2 hover:underline ${idle ? "text-(--running)" : ""}`}
              >
                {changed.length} uncommitted
              </button>
            ) : (
              <span>Clean</span>
            )}
          </>
        ) : (
          <span>{lane.path ? "Worktree no longer exists" : "Threads without a worktree"}</span>
        )}
      </div>
      {showFiles && (
        <ul className="grid max-h-40 gap-0.5 overflow-y-auto pl-4 font-mono text-[11px] text-muted-foreground">
          {changed.map((file) => (
            <li key={file} className="truncate" title={file}>
              {file}
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

function Attention({ view, root }: { view: ProjectView; root: string }) {
  const git = view.git;
  if (!git) return null;
  const name = (index: number) => {
    const lane = git.lanes[index];
    return laneName(lane ? { key: "", branch: lane.branch, path: lane.path, git: lane } : undefined, root);
  };
  const working = new Set(view.sessions.filter((session) => session.endedAt === null).map((session) => session.lane));
  const notes = [
    ...git.overlaps.map(({ file, lanes }) => ({ key: file, text: `${file} is changed in ${lanes.map(name).join(" and ")}` })),
    ...git.lanes.flatMap((lane, index) =>
      lane.path && lane.changed.length && !working.has(lane.path)
        ? [{ key: `idle-${index}`, text: `${name(index)} has ${lane.changed.length} uncommitted files and no agent is working there` }]
        : [],
    ),
  ];
  if (!notes.length) return null;
  return (
    <section
      aria-label="Needs attention"
      className="flex gap-3 rounded-xl border border-(--running)/25 bg-(--running)/6 px-4 py-3 text-[13px]"
    >
      <TriangleAlert className="mt-0.5 size-4 shrink-0 text-(--running)" />
      <ul className="grid gap-1">
        {notes.slice(0, 6).map((note) => (
          <li key={note.key} className="[overflow-wrap:anywhere]">
            {note.text}
          </li>
        ))}
        {notes.length > 6 && <li className="text-muted-foreground">And {notes.length - 6} more</li>}
      </ul>
    </section>
  );
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

export function ProjectGraph({ thread, threads }: { thread: Thread; threads: Thread[] }) {
  const { view, offline } = useProjectView(thread.projectId!);
  const graph = useMemo(() => (view ? layout(view, threads) : null), [view, threads]);
  const [, tick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => tick((count) => count + 1), 60_000);
    return () => clearInterval(timer);
  }, []);

  if (!view || !graph) {
    return (
      <p className="m-auto text-sm text-muted-foreground">
        {offline ? "Can’t reach the server. Retrying…" : "Loading the project…"}
      </p>
    );
  }
  const root = view.project.root;
  const worktrees = view.git?.lanes.filter((lane) => lane.path !== null).length ?? 0;
  const active = view.sessions.filter((session) => session.endedAt === null).length;
  const shownLanes = graph.lanes.flatMap((lane, index) => (lane.git || graph.spans[index] ? [{ lane, index }] : []));

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto grid w-[min(100%-2.5rem,60rem)] gap-6 pt-2 pb-8">
        <header className="grid gap-1">
          <div className="flex items-center gap-2">
            <h2 className="truncate text-lg font-semibold tracking-tight" title={root}>
              {view.project.name}
            </h2>
            <span
              className={`ml-auto flex shrink-0 items-center gap-1.5 text-xs ${offline ? "text-destructive" : "text-muted-foreground"}`}
            >
              <i className={`size-1.5 rounded-full ${offline ? "bg-destructive" : "bg-(--lane-1)"}`} />
              {offline ? "Reconnecting" : "Live"}
            </span>
          </div>
          <p className="text-[13px] text-muted-foreground">
            {view.git
              ? `${plural(worktrees, "worktree")} · based on ${view.git.base ?? "no branch"} · ${plural(active, "active session")}`
              : "Not a git repository"}
          </p>
        </header>

        <Attention view={view} root={root} />

        {shownLanes.length > 0 && (
          <section className="grid gap-2.5" aria-label="Worktrees">
            <h3 className="text-xs font-medium text-muted-foreground">Worktrees</h3>
            <ul className="grid gap-2.5 [grid-template-columns:repeat(auto-fill,minmax(18rem,1fr))]">
              {shownLanes.map(({ lane, index }) => (
                <LaneCard
                  key={lane.key}
                  lane={lane}
                  index={index}
                  sessions={view.sessions}
                  current={lane.path === thread.lane}
                  root={root}
                />
              ))}
            </ul>
          </section>
        )}

        <section className="grid gap-2.5" aria-label="Activity">
          <h3 className="flex items-center gap-4 text-xs font-medium text-muted-foreground">
            Activity
            <span className="ml-auto flex items-center gap-3 font-normal">
              <span className="flex items-center gap-1.5">
                <i className="size-2 rounded-full bg-muted-foreground" />
                Commit
              </span>
              <span className="flex items-center gap-1.5">
                <i className="size-2 rounded-full border-2 border-muted-foreground" />
                Message
              </span>
              <span className="flex items-center gap-1.5">
                <i className="size-2 rotate-45 border-2 border-muted-foreground" />
                Checkpoint
              </span>
            </span>
          </h3>
          {graph.items.length ? (
            <Activity graph={graph} threads={threads} root={root} />
          ) : (
            <p className="rounded-xl border px-4 py-6 text-center text-sm text-muted-foreground">
              Nothing has happened in this project yet.
            </p>
          )}
        </section>
      </div>
    </div>
  );
}
