import { agentNames, type Entry, type GitCommit, type GitLane, type ProjectView, type Session, type Thread } from "@harness/contracts";
import {
  Controls,
  Handle,
  Panel,
  Position,
  ReactFlow,
  type Edge,
  type Node,
  type NodeProps,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { ArrowUpRight, Gauge, TriangleAlert } from "lucide-react";
import { UsagePanel } from "@/components/usage-panel";
import { useMemo, useRef, useState, type ReactNode } from "react";
import { AgentLogo } from "@/components/agent-logo";
import { Markdown } from "@/components/markdown";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { useProjectView } from "@/lib/api";
import { ago, folderName, time } from "@/lib/format";

const itemLimit = 120;
const columnGap = 300;
const rowGap = 84;
const sessionGap = 45 * 60_000;
const labelWidth = 240;
const markSize = 30;

type Lane = { key: string; branch: string | null; path: string | null; git: GitLane | null };
type Item =
  | { kind: "commit"; key: string; lane: number; at: number; commit: GitCommit }
  | { kind: "entry"; key: string; lane: number; at: number; entry: Entry };
type Cluster = {
  id: string;
  kind: "commits" | "session";
  lane: number;
  column: string;
  threadId: number | null;
  items: Item[];
  start: number;
  end: number;
};
type Selection =
  | { kind: "cluster"; id: string }
  | { kind: "lane"; lane: number }
  | { kind: "attention" }
  | { kind: "usage" };
type ClusterData = { cluster: Cluster; tag: { label: string; lane: number; working: Session[] } | null };
type ClusterNode = Node<ClusterData, "cluster">;

const laneColor = (lane: number) => `var(--lane-${lane % 6})`;
const laneName = (lane: Lane | undefined, root: string) =>
  lane?.branch ?? (lane?.path ? (lane.path === root ? "main worktree" : folderName(lane.path)) : "Other threads");
const preview = (text: string) =>
  text
    .replace(/\*\*|__|`/g, "")
    .replace(/(^|\n)\s*(#+|>|[-*])\s+/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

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
    .sort((a, b) => a.at - b.at)
    .slice(-itemLimit);

  const forks = new Set(lanes.flatMap((lane) => (lane.git?.fork ? [lane.git.fork] : [])));
  const clusters: Cluster[] = [];
  const open = new Map<string, Cluster>();
  for (const item of items) {
    const column = item.kind === "commit" ? `${item.lane}` : `${item.lane}:${item.entry.threadId}`;
    let cluster = open.get(column);
    if (!cluster || (item.kind === "entry" && item.at - cluster.end > sessionGap)) {
      cluster = {
        id: `${item.kind === "commit" ? "commits" : "session"}-${item.key}`,
        kind: item.kind === "commit" ? "commits" : "session",
        lane: item.lane,
        column,
        threadId: item.kind === "entry" ? item.entry.threadId : null,
        items: [],
        start: item.at,
        end: item.at,
      };
      clusters.push(cluster);
      open.set(column, cluster);
    }
    cluster.items.push(item);
    cluster.end = item.at;
    if (item.kind === "entry") open.delete(`${item.lane}`);
    if (item.kind === "commit" && forks.has(item.key)) open.delete(column);
  }

  const columns = [...new Set(clusters.map((cluster) => cluster.column))].sort((a, b) => {
    const [laneA, threadA] = a.split(":").map(Number);
    const [laneB, threadB] = b.split(":").map(Number);
    return laneA! - laneB! || (threadA ?? -1) - (threadB ?? -1);
  });
  const x = new Map(columns.map((column, index) => [column, index * columnGap]));
  const byEnd = [...clusters].sort((a, b) => a.end - b.end);
  const heads = new Map<string, string>();
  for (const cluster of byEnd) heads.set(cluster.column, cluster.id);
  const titleOf = new Map(threads.map((thread) => [thread.id, thread.title]));
  const working = (lane: Lane) =>
    lane.path ? view.sessions.filter((session) => session.lane === lane.path && session.endedAt === null) : [];
  const root = view.project.root;

  const nodes: ClusterNode[] = byEnd.map((cluster, index) => {
    const lane = lanes[cluster.lane]!;
    const tag =
      heads.get(cluster.column) !== cluster.id
        ? null
        : cluster.kind === "commits"
          ? { label: laneName(lane, root), lane: cluster.lane, working: working(lane) }
          : { label: titleOf.get(cluster.threadId!) ?? `Thread ${cluster.threadId}`, lane: cluster.lane, working: [] };
    return {
      id: cluster.id,
      type: "cluster",
      position: { x: x.get(cluster.column)!, y: (byEnd.length - 1 - index) * rowGap },
      data: { cluster, tag },
      draggable: false,
      connectable: false,
    };
  });

  const edges = new Map<string, Edge>();
  const stroke = (lane: number, dashed = false) => ({
    stroke: laneColor(lane),
    strokeWidth: 2,
    strokeOpacity: 0.85,
    ...(dashed ? { strokeDasharray: "5 4" } : {}),
  });
  const link = (from: Cluster, to: Cluster, lane: number, dashed = false) => {
    if (from.id === to.id) return;
    const id = `${from.id}>${to.id}`;
    edges.set(id, { id, source: from.id, target: to.id, style: stroke(lane, dashed) });
  };
  const clusterOf = new Map(clusters.flatMap((cluster) => cluster.items.map((item) => [item.key, cluster] as const)));
  const previous = new Map<string, Cluster>();
  for (const cluster of clusters) {
    const before = previous.get(cluster.column);
    if (before) link(before, cluster, cluster.lane);
    else if (cluster.kind === "session") {
      const commits = previous.get(`${cluster.lane}`);
      if (commits) link(commits, cluster, cluster.lane, true);
    }
    previous.set(cluster.column, cluster);
  }
  lanes.forEach((lane, index) => {
    const fork = lane.git?.fork ? clusterOf.get(lane.git.fork) : undefined;
    const first = clusters.find((cluster) => cluster.lane === index && cluster.kind === "commits");
    if (fork && first) link(fork, first, index);
  });
  for (const item of items) {
    if (item.kind !== "commit") continue;
    for (const parent of item.commit.parents.slice(1)) {
      const from = clusterOf.get(parent);
      const to = clusterOf.get(item.key)!;
      if (from && from.lane !== to.lane) link(from, to, from.lane, true);
    }
  }

  for (const item of items) {
    if (item.kind !== "entry" || !item.entry.fromThread) continue;
    const to = clusterOf.get(item.key)!;
    const from = clusters
      .filter((cluster) => cluster.threadId === item.entry.fromThread && cluster.start <= item.at)
      .at(-1);
    if (!from || from.id === to.id) continue;
    const id = `message-${item.key}`;
    edges.set(id, { id, source: from.id, target: to.id, animated: true, style: stroke(from.lane, true) });
  }

  return { lanes, items, clusters, nodes, edges: [...edges.values()] };
}

function Tag({ label, lane, working }: { label: string; lane: number; working: Session[] }) {
  return (
    <span
      className="absolute -top-8 left-0 flex max-w-full items-center gap-1.5 rounded-md border bg-background px-2 py-0.5 text-xs font-medium"
      style={{ borderColor: laneColor(lane) }}
    >
      <i className="size-1.5 shrink-0 rounded-full" style={{ background: laneColor(lane) }} />
      <span className="truncate">{label}</span>
      {working.map((session) => (
        <span key={session.id} className="relative" title={`${session.agent} is working here`}>
          <AgentLogo name={session.agent} className="size-3" />
          <i className="absolute -top-0.5 -right-0.5 size-1.5 animate-pulse rounded-full bg-(--running)" />
        </span>
      ))}
    </span>
  );
}

const agentsIn = (cluster: Cluster) => [
  ...new Set(cluster.items.flatMap((item) => (item.kind === "entry" && item.entry.author !== "You" ? [item.entry.author] : []))),
];

function ClusterMark({ cluster, selected }: { cluster: Cluster; selected: boolean }) {
  const color = laneColor(cluster.lane);
  const count = cluster.items.length;
  const style = {
    width: markSize,
    height: markSize,
    borderColor: color,
    ...(selected ? { boxShadow: `0 0 0 4px color-mix(in srgb, ${color} 30%, transparent)` } : {}),
  };
  if (cluster.kind === "commits") {
    return (
      <span className="grid shrink-0 place-items-center rounded-full border-[3px] bg-background text-[11px] font-semibold tabular-nums transition-[transform,box-shadow] duration-150 ease-(--ease-out) group-hover:scale-110 group-active:scale-95" style={style}>
        {count > 1 ? count : <i className="size-1.5 rounded-full" style={{ background: color }} />}
      </span>
    );
  }
  const agents = agentsIn(cluster);
  return (
    <span className="relative grid shrink-0 place-items-center rounded-full border-2 bg-background transition-[transform,box-shadow] duration-150 ease-(--ease-out) group-hover:scale-110 group-active:scale-95" style={style}>
      {agents.length ? (
        agentNames.some((agent) => agent === agents[0]) ? (
          <AgentLogo name={agents[0]!} className="size-3.5" />
        ) : (
          <span className="text-[11px] font-semibold">{agents[0]![0]}</span>
        )
      ) : (
        <span className="text-[10px] font-semibold">You</span>
      )}
      {agents.length > 1 && (
        <span className="absolute -right-2 -bottom-1.5 rounded-full border bg-background p-0.5">
          <AgentLogo name={agents[1]!} className="size-2.5" />
        </span>
      )}
    </span>
  );
}

function ClusterPoint({ data, selected }: NodeProps<ClusterNode>) {
  const { cluster, tag } = data;
  const handle = { left: markSize / 2, top: markSize / 2, opacity: 0, border: 0, minWidth: 1, minHeight: 1, width: 1, height: 1 };
  const latest = cluster.items.at(-1)!;
  let title: string;
  let detail: string;
  if (cluster.kind === "commits") {
    const commits = cluster.items.flatMap((item) => (item.kind === "commit" ? [item.commit] : []));
    const newest = commits.at(-1)!;
    title = newest.subject;
    detail =
      commits.length > 1
        ? `${commits.length} commits · ${commits[0]!.sha.slice(0, 7)}…${newest.sha.slice(0, 7)} · ${ago(newest.date)}`
        : `${newest.sha.slice(0, 7)} · ${newest.author} · ${ago(newest.date)}`;
  } else {
    const agents = agentsIn(cluster);
    const you = cluster.items.some((item) => item.kind === "entry" && item.entry.author === "You");
    const people = [...agents, ...(you ? ["you"] : [])];
    const last = [...cluster.items].reverse().find((item) => item.kind === "entry" && item.entry.author !== "You") ?? latest;
    title = last.kind === "entry" ? preview(last.entry.text) : "";
    const minutes = Math.round((cluster.end - cluster.start) / 60_000);
    detail = `${plural(cluster.items.length, "message")} · ${people.join(", ")} · ${
      minutes > 1 ? `${minutes}m long · ` : ""
    }${ago(new Date(cluster.end).toISOString())}`;
  }
  return (
    <div className="graph-node group relative flex items-start gap-3" style={{ width: markSize + 12 + labelWidth }}>
      {tag && <Tag {...tag} />}
      <Handle type="target" position={Position.Bottom} style={handle} isConnectable={false} />
      <Handle type="source" position={Position.Top} style={handle} isConnectable={false} />
      <ClusterMark cluster={cluster} selected={selected} />
      <span className="grid min-w-0 flex-1 gap-1 pt-1">
        <span className="line-clamp-2 text-sm leading-snug text-foreground/85 transition-colors duration-150 group-hover:text-foreground">{title}</span>
        <span className="truncate text-xs text-muted-foreground">{detail}</span>
      </span>
    </div>
  );
}

const nodeTypes = { cluster: ClusterPoint };

function SheetHeading({
  lane,
  laneIndex,
  meta,
  title,
  action,
}: {
  lane: string;
  laneIndex: number;
  meta: string;
  title: string;
  action?: ReactNode;
}) {
  return (
    <header className="grid gap-2 pr-8">
      <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <i className="size-1.5 rounded-full" style={{ background: laneColor(laneIndex) }} />
        <span className="truncate">{lane}</span>
        <span aria-hidden>·</span>
        <span className="shrink-0 tabular-nums">{meta}</span>
      </p>
      <SheetTitle className="line-clamp-2 text-[15px] leading-snug font-medium">{title}</SheetTitle>
      {action}
    </header>
  );
}

function Message({ entry, showAuthor }: { entry: Entry; showAuthor: boolean }) {
  const [open, setOpen] = useState(false);
  const mine = entry.author === "You";
  const long = entry.text.length > 360;
  return (
    <li className={`grid grid-cols-[1.25rem_1fr] gap-x-3 ${showAuthor ? "mt-5 first:mt-0" : "mt-3"}`}>
      <span className="pt-0.5">
        {showAuthor &&
          (mine ? (
            <span className="grid size-5 place-items-center rounded-full bg-foreground/10 text-[9px] font-semibold">Y</span>
          ) : (
            <span className="grid size-5 place-items-center">
              <AgentLogo name={entry.author} className="size-4" />
            </span>
          ))}
      </span>
      <div className="grid min-w-0 gap-1">
        {showAuthor && (
          <p className="flex items-baseline gap-2 text-[13px]">
            <span className="font-medium">{entry.kind === "checkpoint" ? "Checkpoint" : mine ? "You" : entry.author}</span>
            {entry.to && <span className="text-muted-foreground">to {entry.to}</span>}
            <time className="ml-auto text-xs text-muted-foreground tabular-nums" dateTime={entry.createdAt}>
              {time(entry.createdAt)}
            </time>
          </p>
        )}
        {mine ? (
          <p className="text-[13px] leading-relaxed whitespace-pre-wrap text-foreground/90 [overflow-wrap:anywhere]">{entry.text}</p>
        ) : (
          <div
            className={`relative text-foreground/90 [&_.markdown]:text-[13px]! [&_.markdown]:leading-relaxed! [&_.markdown_:is(h1,h2,h3,h4)]:text-[13px]! [&_.markdown_:is(h1,h2,h3,h4)]:mt-3! ${
              long && !open ? "max-h-32 overflow-hidden [mask-image:linear-gradient(to_bottom,black_60%,transparent)]" : ""
            }`}
          >
            <Markdown>{entry.text}</Markdown>
          </div>
        )}
        {long && !mine && (
          <button
            type="button"
            onClick={() => setOpen(!open)}
            className="press justify-self-start text-xs text-muted-foreground transition-colors hover:text-foreground"
          >
            {open ? "Show less" : "Show more"}
          </button>
        )}
      </div>
    </li>
  );
}

function ClusterDetails({ cluster, lane, threads }: { cluster: Cluster; lane: string; threads: Thread[] }) {
  if (cluster.kind === "commits") {
    const commits = cluster.items.flatMap((item) => (item.kind === "commit" ? [item.commit] : [])).reverse();
    if (commits.length === 1) {
      const commit = commits[0]!;
      return (
        <>
          <SheetHeading lane={lane} laneIndex={cluster.lane} meta={`${ago(commit.date)} ago`} title={commit.subject} />
          <SheetDescription className="sr-only">Commit on {lane}</SheetDescription>
          <dl className="grid grid-cols-[5rem_1fr] gap-x-4 gap-y-2.5 text-[13px]">
            <dt className="text-muted-foreground">Commit</dt>
            <dd className="font-mono text-xs leading-5 [overflow-wrap:anywhere]">{commit.sha}</dd>
            <dt className="text-muted-foreground">Author</dt>
            <dd>{commit.author}</dd>
            <dt className="text-muted-foreground">Date</dt>
            <dd className="tabular-nums">{new Date(commit.date).toLocaleString()}</dd>
            {commit.parents.length > 1 && (
              <>
                <dt className="text-muted-foreground">Merge of</dt>
                <dd className="font-mono text-xs leading-5">{commit.parents.map((parent) => parent.slice(0, 7)).join(", ")}</dd>
              </>
            )}
          </dl>
        </>
      );
    }
    return (
      <>
        <SheetHeading
          lane={lane}
          laneIndex={cluster.lane}
          meta={`${ago(commits.at(-1)!.date)} – ${ago(commits[0]!.date)} ago`}
          title={`${commits.length} commits`}
        />
        <SheetDescription className="sr-only">Commits on {lane}</SheetDescription>
        <ol className="-mx-2 grid min-h-0 flex-1 content-start overflow-y-auto">
          {commits.map((commit) => (
            <li key={commit.sha} className="grid gap-0.5 rounded-lg px-2 py-2">
              <span className="text-[13px] leading-snug [overflow-wrap:anywhere]">{commit.subject}</span>
              <span className="text-xs text-muted-foreground tabular-nums">
                <code className="font-mono">{commit.sha.slice(0, 7)}</code> · {commit.author} · {ago(commit.date)} ago
              </span>
            </li>
          ))}
        </ol>
      </>
    );
  }
  const thread = threads.find(({ id }) => id === cluster.threadId);
  const entries = cluster.items.flatMap((item) => (item.kind === "entry" ? [item.entry] : []));
  const start = time(entries[0]!.createdAt);
  const end = time(entries.at(-1)!.createdAt);
  return (
    <>
      <SheetHeading
        lane={lane}
        laneIndex={cluster.lane}
        meta={start === end ? start : `${start} – ${end}`}
        title={thread?.title ?? `Thread ${cluster.threadId}`}
        action={
          <a
            href={`#/${cluster.threadId}`}
            className="group/open inline-flex items-center gap-1 justify-self-start rounded-md text-xs text-muted-foreground outline-none transition-colors duration-150 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          >
            Open thread
            <ArrowUpRight className="size-3.5 transition-transform duration-150 ease-(--ease-out) group-hover/open:translate-x-px group-hover/open:-translate-y-px" />
          </a>
        }
      />
      <SheetDescription className="sr-only">{plural(entries.length, "message")}</SheetDescription>
      <ol className="-mr-2 min-h-0 flex-1 overflow-y-auto pr-2 pb-4">
        {entries.map((entry, index) => (
          <Message
            key={entry.id}
            entry={entry}
            showAuthor={index === 0 || entries[index - 1]!.author !== entry.author}
          />
        ))}
      </ol>
    </>
  );
}

function LaneDetails({ lane, name, root, sessions }: { lane: Lane; name: string; root: string; sessions: Session[] }) {
  const git = lane.git;
  const working = sessions.filter((session) => session.lane === lane.path && session.endedAt === null);
  return (
    <>
      <SheetTitle className="pr-8 text-base">{name}</SheetTitle>
      <SheetDescription className="[overflow-wrap:anywhere]">
        {lane.path ? (lane.path === root ? "Main worktree" : lane.path) : "Not checked out in a worktree"}
      </SheetDescription>
      {git && (
        <dl className="grid grid-cols-[8rem_1fr] gap-y-2 text-[13px]">
          <dt className="text-muted-foreground">Compared to base</dt>
          <dd>{git.base ? "This is the base branch" : `${git.ahead} ahead, ${git.behind} behind`}</dd>
          <dt className="text-muted-foreground">Head</dt>
          <dd className="font-mono text-xs">{git.head.slice(0, 7)}</dd>
          <dt className="text-muted-foreground">Agents here</dt>
          <dd>{working.length ? working.map((session) => session.agent).join(", ") : "None"}</dd>
        </dl>
      )}
      {git && git.changed.length > 0 && (
        <section className="grid min-h-0 gap-2">
          <h3 className="text-[13px] font-medium">{plural(git.changed.length, "uncommitted file")}</h3>
          <ul className="grid max-h-80 gap-1 overflow-y-auto font-mono text-xs text-muted-foreground">
            {git.changed.map((file) => (
              <li key={file} className="[overflow-wrap:anywhere]">
                {file}
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}

const behindLimit = 20;

function attention(view: ProjectView, threads: Thread[], name: (index: number) => string) {
  const git = view.git;
  const working = new Set(view.sessions.filter((session) => session.endedAt === null).map((session) => session.lane));
  const stopped = threads
    .filter((thread) => thread.projectId === view.project.id)
    .flatMap((thread) =>
      thread.agents
        .filter((agent) => agent.state === "error")
        .map((agent) => `${agent.name} stopped in “${thread.title}”${agent.error ? `: ${agent.error}` : ""}`),
    );
  return [
    ...stopped,
    ...(git?.overlaps.map(({ file, lanes }) => `${file} is changed in ${lanes.map(name).join(" and ")}`) ?? []),
    ...(git?.lanes.flatMap((lane, index) =>
      lane.path && lane.changed.length && !working.has(lane.path)
        ? [`${name(index)}: ${plural(lane.changed.length, "uncommitted file")}, no agent working`]
        : [],
    ) ?? []),
    ...(git?.lanes.flatMap((lane, index) =>
      !lane.base && lane.behind > behindLimit
        ? [`${name(index)} is ${lane.behind} commits behind ${git.base ?? "the base branch"}; merging will get harder`]
        : [],
    ) ?? []),
  ];
}

export function ProjectGraph({ thread, threads }: { thread: Thread; threads: Thread[] }) {
  const { view, offline } = useProjectView(thread.projectId!);
  const graph = useMemo(() => (view ? layout(view, threads) : null), [view, threads]);
  const [selection, setSelection] = useState<Selection | null>(null);
  const sheetBody = useRef<HTMLDivElement>(null);

  if (!view || !graph) {
    return (
      <p className="m-auto text-sm text-muted-foreground">
        Loading the project…
      </p>
    );
  }
  const root = view.project.root;
  const name = (index: number) => laneName(graph.lanes[index], root);
  const notes = attention(view, threads, name);
  const active = view.sessions.filter((session) => session.endedAt === null).length;
  const shown = graph.lanes.flatMap((lane, index) =>
    lane.git || graph.items.some((item) => item.lane === index) ? [index] : [],
  );
  const cluster = selection?.kind === "cluster" ? graph.clusters.find(({ id }) => id === selection.id) : undefined;
  const lane = selection?.kind === "lane" ? graph.lanes[selection.lane] : undefined;

  return (
    <>
      <div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1.5 px-5 pt-1 pb-2 text-xs">
        <span className="flex items-center gap-1.5 text-muted-foreground" title={offline ? "Reconnecting" : "Updating live"}>
          <i className={`size-1.5 rounded-full ${offline ? "bg-destructive" : "bg-(--lane-1)"}`} />
          {view.git ? `Based on ${view.git.base ?? "no branch"}` : "Not a git repository"} · {plural(active, "active session")}
        </span>
        <span className="flex min-w-0 flex-wrap gap-1">
          {shown.map((index) => {
            const changed = graph.lanes[index]!.git?.changed.length ?? 0;
            return (
              <button
                key={index}
                type="button"
                onClick={() => setSelection({ kind: "lane", lane: index })}
                className="press -my-0.5 flex max-w-64 items-center gap-1.5 rounded-md px-2 py-1 text-foreground hover:bg-muted"
              >
                <i className="size-2 shrink-0 rounded-full" style={{ background: laneColor(index) }} />
                <span className="truncate">{name(index)}</span>
                {changed > 0 && <span className="shrink-0 text-(--running)">{changed} changed</span>}
              </button>
            );
          })}
        </span>
        <button
          type="button"
          onClick={() => setSelection({ kind: "usage" })}
          className="press ml-auto flex items-center gap-1.5 rounded-md px-2 py-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
        >
          <Gauge className="size-3.5" />
          Usage
        </button>
        {notes.length > 0 && (
          <button
            type="button"
            onClick={() => setSelection({ kind: "attention" })}
            className="press flex items-center gap-1.5 rounded-md px-2 py-0.5 text-(--running) hover:bg-(--running)/10"
          >
            <TriangleAlert className="size-3.5" />
            {plural(notes.length, "issue")}
          </button>
        )}
      </div>
      <div className="relative min-h-0 flex-1 [--xy-background-color:transparent] [--xy-controls-button-background-color:var(--panel)] [--xy-controls-button-border-color:var(--border)] [--xy-controls-button-background-color-hover:var(--muted)] [--xy-minimap-background-color:var(--panel)]">
        <ReactFlow
          nodes={graph.nodes}
          edges={graph.edges}
          nodeTypes={nodeTypes}
          nodesDraggable={false}
          nodesConnectable={false}
          fitView
          fitViewOptions={{ padding: "48px", minZoom: 0.6, maxZoom: 1 }}
          minZoom={0.15}
          maxZoom={1.5}
          proOptions={{ hideAttribution: true }}
          onNodeClick={(_, node) => setSelection({ kind: "cluster", id: node.id })}
          onPaneClick={() => setSelection(null)}
        >
          {graph.items.length === 0 && (
            <Panel position="top-center" className="mt-40! text-sm text-muted-foreground">
              Nothing has happened in this project yet.
            </Panel>
          )}
          <Controls
            showInteractive={false}
            position="bottom-left"
            className="m-4! overflow-hidden rounded-lg bg-(--panel) shadow-[0_0_0_1px_var(--border),0_2px_8px_rgb(0_0_0/0.06)]! [&_button]:border-0!"
          />
        </ReactFlow>
      </div>
      <Sheet open={selection?.kind === "attention" || selection?.kind === "usage" || cluster !== undefined || lane !== undefined} onOpenChange={(open) => !open && setSelection(null)}>
        <SheetContent className="gap-5 p-6 sm:max-w-md" initialFocus={sheetBody}>
          <div ref={sheetBody} tabIndex={-1} className="sr-only" />
          {cluster && <ClusterDetails cluster={cluster} lane={name(cluster.lane)} threads={threads} />}
          {lane && selection?.kind === "lane" && (
            <LaneDetails lane={lane} name={name(selection.lane)} root={root} sessions={view.sessions} />
          )}
          {selection?.kind === "usage" && <UsagePanel projectId={view.project.id} threads={threads} current={thread.id} />}
          {selection?.kind === "attention" && (
            <>
              <SheetTitle className="text-base">Needs attention</SheetTitle>
              <SheetDescription>{view.project.name}</SheetDescription>
              <ul className="grid gap-2.5 text-[13px]">
                {notes.map((note) => (
                  <li key={note} className="flex gap-2 [overflow-wrap:anywhere]">
                    <TriangleAlert className="mt-0.5 size-3.5 shrink-0 text-(--running)" />
                    {note}
                  </li>
                ))}
              </ul>
            </>
          )}
        </SheetContent>
      </Sheet>
    </>
  );
}
