import type { Entry, GitCommit, GitLane, ProjectView, Session, Thread } from "@harness/contracts";
import {
  Controls,
  Handle,
  MiniMap,
  Panel,
  Position,
  ReactFlow,
  type Edge,
  type Node,
  type NodeProps,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { TriangleAlert } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { AgentLogo } from "@/components/agent-logo";
import { Markdown } from "@/components/markdown";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { useProjectView } from "@/lib/api";
import { ago, folderName, time } from "@/lib/format";

const itemLimit = 120;
const columnGap = 320;
const rowGap = 60;
const labelWidth = 260;
const markSize = 28;

type Lane = { key: string; branch: string | null; path: string | null; git: GitLane | null };
type Item =
  | { kind: "commit"; key: string; lane: number; at: number; commit: GitCommit }
  | { kind: "entry"; key: string; lane: number; at: number; entry: Entry };
type Selection = { kind: "item"; key: string } | { kind: "lane"; lane: number } | { kind: "attention" };
type ItemData = { item: Item; tag: { label: string; lane: number; working: Session[] } | null };
type ItemNode = Node<ItemData, "item">;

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

  const rowKey = (item: Item) => (item.kind === "commit" ? `${item.lane}` : `${item.lane}:${item.entry.threadId}`);
  const rowKeys = [...new Set(items.map(rowKey))].sort((a, b) => {
    const [laneA, threadA] = a.split(":").map(Number);
    const [laneB, threadB] = b.split(":").map(Number);
    return laneA! - laneB! || (threadA ?? -1) - (threadB ?? -1);
  });
  const row = new Map(rowKeys.map((key, index) => [key, index]));
  const heads = new Map<string, string>();
  for (const item of items) heads.set(rowKey(item), item.key);
  const titleOf = new Map(threads.map((thread) => [thread.id, thread.title]));
  const working = (lane: Lane) =>
    lane.path ? view.sessions.filter((session) => session.lane === lane.path && session.endedAt === null) : [];
  const root = view.project.root;

  const nodes: ItemNode[] = items.map((item, index) => {
    const isHead = heads.get(rowKey(item)) === item.key;
    const lane = lanes[item.lane]!;
    const tag = !isHead
      ? null
      : item.kind === "commit"
        ? { label: laneName(lane, root), lane: item.lane, working: working(lane) }
        : { label: titleOf.get(item.entry.threadId) ?? `Thread ${item.entry.threadId}`, lane: item.lane, working: [] };
    return {
      id: item.key,
      type: "item",
      position: { x: row.get(rowKey(item))! * columnGap, y: (items.length - 1 - index) * rowGap },
      data: { item, tag },
      draggable: false,
      connectable: false,
    };
  });

  const edges: Edge[] = [];
  const stroke = (lane: number, dashed = false) => ({
    stroke: laneColor(lane),
    strokeWidth: 2,
    strokeOpacity: 0.85,
    ...(dashed ? { strokeDasharray: "5 4" } : {}),
  });
  const previous = new Map<string, string>();
  for (const item of items) {
    const key = rowKey(item);
    const before = previous.get(key) ?? (item.kind === "entry" ? previous.get(`${item.lane}`) : undefined);
    if (before) {
      edges.push({
        id: `${before}>${item.key}`,
        source: before,
        target: item.key,
        style: stroke(item.lane, item.kind === "entry" && !previous.has(key)),
      });
    }
    previous.set(key, item.key);
  }
  const present = new Set(items.map((item) => item.key));
  lanes.forEach((lane, index) => {
    const fork = lane.git?.fork;
    const first = items.find((item) => item.lane === index);
    if (fork && first && present.has(fork)) {
      edges.push({ id: `fork-${index}`, source: fork, target: first.key, style: stroke(index) });
    }
  });
  for (const item of items) {
    if (item.kind !== "commit") continue;
    for (const parent of item.commit.parents.slice(1)) {
      const source = items.find((other) => other.key === parent);
      if (source && source.lane !== item.lane) {
        edges.push({ id: `merge-${parent}>${item.key}`, source: parent, target: item.key, style: stroke(source.lane, true) });
      }
    }
  }

  return { lanes, items, nodes, edges };
}

function Tag({ label, lane, working }: { label: string; lane: number; working: Session[] }) {
  return (
    <span
      className="absolute -top-8 left-0 flex max-w-80 items-center gap-1.5 rounded-md border bg-background px-2 py-0.5 text-[11px] font-medium"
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

function Mark({ item, selected }: { item: Item; selected: boolean }) {
  const color = laneColor(item.lane);
  const ring = selected ? { boxShadow: `0 0 0 4px color-mix(in srgb, ${color} 30%, transparent)` } : {};
  if (item.kind === "commit") {
    return (
      <span className="grid place-items-center" style={{ width: markSize, height: markSize }}>
        <i className="size-3.5 rounded-full border-[3px] bg-background" style={{ borderColor: color, ...ring }} />
      </span>
    );
  }
  const { entry } = item;
  if (entry.kind === "checkpoint") {
    return (
      <span className="grid place-items-center" style={{ width: markSize, height: markSize }}>
        <i className="size-3 rotate-45 bg-background outline-2" style={{ outlineColor: color, ...ring }} />
      </span>
    );
  }
  return (
    <span
      className="grid place-items-center rounded-full border-2 bg-background"
      style={{ width: markSize, height: markSize, borderColor: color, ...ring }}
    >
      {entry.author === "You" ? (
        <span className="text-[10px] font-semibold">You</span>
      ) : (
        <AgentLogo name={entry.author} className="size-3.5" />
      )}
    </span>
  );
}

function ItemPoint({ data, selected }: NodeProps<ItemNode>) {
  const { item, tag } = data;
  const handle = { left: markSize / 2, top: markSize / 2, opacity: 0, border: 0, minWidth: 1, minHeight: 1, width: 1, height: 1 };
  return (
    <div className="group relative flex items-start gap-3" style={{ width: markSize + 12 + labelWidth }}>
      {tag && <Tag {...tag} />}
      <Handle type="target" position={Position.Bottom} style={handle} isConnectable={false} />
      <Handle type="source" position={Position.Top} style={handle} isConnectable={false} />
      <Mark item={item} selected={selected} />
      <span className="grid min-w-0 flex-1 gap-0.5 pt-0.5">
        {item.kind === "commit" ? (
          <>
            <span className="truncate text-[13px] font-medium group-hover:underline">{item.commit.subject}</span>
            <span className="truncate text-[11px] text-muted-foreground">
              <code className="font-mono">{item.commit.sha.slice(0, 7)}</code> · {item.commit.author} · {ago(item.commit.date)}
            </span>
          </>
        ) : (
          <>
            <span className="truncate text-[13px] group-hover:underline">
              <span className="font-medium">{item.entry.kind === "checkpoint" ? "Checkpoint" : item.entry.author}</span>
              {item.entry.to && <span className="text-muted-foreground"> → {item.entry.to}</span>}
              <span className="text-muted-foreground"> · {ago(item.entry.createdAt)}</span>
            </span>
            <span className="truncate text-[12px] text-muted-foreground">{preview(item.entry.text)}</span>
          </>
        )}
      </span>
    </div>
  );
}

const nodeTypes = { item: ItemPoint };

function ItemDetails({ item, lane, threads }: { item: Item; lane: string; threads: Thread[] }) {
  if (item.kind === "commit") {
    const { sha, subject, author, date, parents } = item.commit;
    return (
      <>
        <SheetTitle className="pr-8 text-base leading-snug">{subject}</SheetTitle>
        <SheetDescription>Commit on {lane}</SheetDescription>
        <dl className="grid grid-cols-[6rem_1fr] gap-y-2 text-[13px]">
          <dt className="text-muted-foreground">SHA</dt>
          <dd className="font-mono text-xs [overflow-wrap:anywhere]">{sha}</dd>
          <dt className="text-muted-foreground">Author</dt>
          <dd>{author}</dd>
          <dt className="text-muted-foreground">Date</dt>
          <dd>{new Date(date).toLocaleString()}</dd>
          <dt className="text-muted-foreground">Parents</dt>
          <dd className="font-mono text-xs">{parents.map((parent) => parent.slice(0, 7)).join(", ") || "None"}</dd>
        </dl>
      </>
    );
  }
  const { entry } = item;
  const thread = threads.find(({ id }) => id === entry.threadId);
  return (
    <>
      <SheetTitle className="flex items-center gap-2 pr-8 text-base">
        <AgentLogo name={entry.author} />
        {entry.kind === "checkpoint" ? "Checkpoint" : entry.author}
        {entry.to && <span className="font-normal text-muted-foreground">to {entry.to}</span>}
      </SheetTitle>
      <SheetDescription>
        {time(entry.createdAt)} on {lane} ·{" "}
        <a className="text-foreground underline underline-offset-2" href={`#/${entry.threadId}`}>
          {thread?.title ?? `thread ${entry.threadId}`}
        </a>
      </SheetDescription>
      <div className="min-h-0 flex-1 overflow-y-auto [&_.markdown]:text-sm!">
        <Markdown>{entry.text}</Markdown>
      </div>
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

function attention(view: ProjectView, name: (index: number) => string) {
  const git = view.git;
  if (!git) return [];
  const working = new Set(view.sessions.filter((session) => session.endedAt === null).map((session) => session.lane));
  return [
    ...git.overlaps.map(({ file, lanes }) => `${file} is changed in ${lanes.map(name).join(" and ")}`),
    ...git.lanes.flatMap((lane, index) =>
      lane.path && lane.changed.length && !working.has(lane.path)
        ? [`${name(index)}: ${plural(lane.changed.length, "uncommitted file")}, no agent working`]
        : [],
    ),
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
        {offline ? "Can’t reach the server. Retrying…" : "Loading the project…"}
      </p>
    );
  }
  const root = view.project.root;
  const name = (index: number) => laneName(graph.lanes[index], root);
  const notes = attention(view, name);
  const active = view.sessions.filter((session) => session.endedAt === null).length;
  const shown = graph.lanes.flatMap((lane, index) =>
    lane.git || graph.items.some((item) => item.lane === index) ? [index] : [],
  );
  const item = selection?.kind === "item" ? graph.items.find(({ key }) => key === selection.key) : undefined;
  const lane = selection?.kind === "lane" ? graph.lanes[selection.lane] : undefined;

  return (
    <>
      <div className="flex min-h-11 shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-t border-b px-4 py-2 text-xs">
        <span className="flex items-center gap-1.5 text-muted-foreground" title={offline ? "Reconnecting" : "Updating live"}>
          <i className={`size-1.5 rounded-full ${offline ? "bg-destructive" : "bg-(--lane-1)"}`} />
          {view.git ? `Based on ${view.git.base ?? "no branch"}` : "Not a git repository"} · {plural(active, "active session")}
        </span>
        <span className="flex min-w-0 flex-wrap gap-1.5">
          {shown.map((index) => {
            const changed = graph.lanes[index]!.git?.changed.length ?? 0;
            return (
              <button
                key={index}
                type="button"
                onClick={() => setSelection({ kind: "lane", lane: index })}
                className="flex max-w-64 items-center gap-1.5 rounded-md border px-2 py-0.5 hover:bg-muted"
              >
                <i className="size-2 shrink-0 rounded-full" style={{ background: laneColor(index) }} />
                <span className="truncate">{name(index)}</span>
                {changed > 0 && <span className="shrink-0 text-(--running)">{changed} changed</span>}
              </button>
            );
          })}
        </span>
        {notes.length > 0 && (
          <button
            type="button"
            onClick={() => setSelection({ kind: "attention" })}
            className="ml-auto flex items-center gap-1.5 rounded-md px-2 py-0.5 text-(--running) hover:bg-(--running)/10"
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
          onInit={(flow) => flow.setViewport({ x: 40, y: 56, zoom: 1 })}
          minZoom={0.15}
          maxZoom={1.5}
          proOptions={{ hideAttribution: true }}
          onNodeClick={(_, node) => setSelection({ kind: "item", key: node.id })}
          onPaneClick={() => setSelection(null)}
        >
          {graph.items.length === 0 && (
            <Panel position="top-center" className="mt-40! text-sm text-muted-foreground">
              Nothing has happened in this project yet.
            </Panel>
          )}
          <Controls showInteractive={false} className="overflow-hidden rounded-lg border shadow-sm!" />
          <MiniMap
            pannable
            zoomable
            className="hidden overflow-hidden rounded-lg border md:block"
            style={{ width: 168, height: 104 }}
            nodeColor={(node) => laneColor((node.data as ItemData).item.lane)}
            maskColor="color-mix(in srgb, var(--background) 60%, transparent)"
          />
        </ReactFlow>
      </div>
      <Sheet open={selection?.kind === "attention" || item !== undefined || lane !== undefined} onOpenChange={(open) => !open && setSelection(null)}>
        <SheetContent className="gap-4 p-5 sm:max-w-md" initialFocus={sheetBody}>
          <div ref={sheetBody} tabIndex={-1} className="sr-only" />
          {item && <ItemDetails item={item} lane={name(item.lane)} threads={threads} />}
          {lane && selection?.kind === "lane" && (
            <LaneDetails lane={lane} name={name(selection.lane)} root={root} sessions={view.sessions} />
          )}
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
