import type { Entry, GitCommit, GitLane, ProjectView, Session, Thread } from "@harness/contracts";
import { TriangleAlert } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { AgentLogo } from "@/components/agent-logo";
import { useProjectView } from "@/lib/api";
import { ago, folderName, time } from "@/lib/format";

const columnWidth = 26;
const rowHeight = 52;
const columnLimit = 90;
const padding = 20;

type Row = { key: string; branch: string | null; path: string | null; lane: GitLane | null };
type Item =
  | { kind: "commit"; key: string; row: number; at: number; commit: GitCommit }
  | { kind: "entry"; key: string; row: number; at: number; entry: Entry };

function layout(view: ProjectView, threads: Thread[]) {
  const lanes = view.git?.lanes ?? [];
  const rows: Row[] = lanes.map((lane, index) => ({ key: `lane-${index}`, branch: lane.branch, path: lane.path, lane }));
  const rowOfPath = new Map(rows.flatMap((row, index) => (row.path ? [[row.path, index] as const] : [])));
  const laneOfThread = new Map(threads.map((thread) => [thread.id, thread.lane]));
  const rowFor = (path: string | null | undefined) => {
    if (!path) path = "unknown";
    let index = rowOfPath.get(path);
    if (index === undefined) {
      index = rows.push({ key: `path-${path}`, branch: null, path, lane: null }) - 1;
      rowOfPath.set(path, index);
    }
    return index;
  };

  const items: Item[] = [
    ...(view.git?.commits ?? []).map((commit): Item => ({
      kind: "commit",
      key: commit.sha,
      row: commit.lane,
      at: Date.parse(commit.date),
      commit,
    })),
    ...view.entries
      .filter((entry) => entry.kind !== "notice" || entry.author !== "Harness")
      .map((entry): Item => ({
        kind: "entry",
        key: `entry-${entry.id}`,
        row: rowFor(laneOfThread.get(entry.threadId)),
        at: Date.parse(entry.createdAt),
        entry,
      })),
  ]
    .sort((a, b) => a.at - b.at)
    .slice(-columnLimit);

  const column = new Map(items.map((item, index) => [item.key, index]));
  const x = (index: number) => padding + index * columnWidth;
  const y = (row: number) => rowHeight / 2 + row * rowHeight;

  const spans = rows.map((_, row) => {
    const own = items.flatMap((item, index) => (item.row === row ? [index] : []));
    return own.length ? { from: own[0]!, to: own.at(-1)! } : null;
  });

  const links: { key: string; from: [number, number]; to: [number, number] }[] = [];
  lanes.forEach((lane, row) => {
    const first = items.findIndex((item) => item.row === row && item.kind === "commit");
    if (first === -1 || !lane.fork) return;
    const forkCommit = view.git!.commits.find((commit) => commit.sha === lane.fork);
    const fork = column.get(lane.fork);
    if (forkCommit && fork !== undefined) {
      links.push({ key: `fork-${row}`, from: [x(fork), y(forkCommit.lane)], to: [x(first), y(row)] });
    }
  });
  for (const item of items) {
    if (item.kind !== "commit") continue;
    for (const parent of item.commit.parents.slice(1)) {
      const source = view.git!.commits.find((commit) => commit.sha === parent);
      const at = column.get(parent);
      if (source && at !== undefined) {
        links.push({ key: `merge-${item.key}-${parent}`, from: [x(at), y(source.lane)], to: [x(column.get(item.key)!), y(item.row)] });
      }
    }
  }
  return { rows, items, spans, links, x, y, width: x(Math.max(items.length - 1, 0)) + padding * 2 };
}

const laneColor = (row: number) => `var(--lane-${row % 6})`;

function curve([x1, y1]: [number, number], [x2, y2]: [number, number]) {
  const bend = Math.min(Math.abs(x2 - x1), columnWidth * 1.5);
  return `M${x1},${y1} C${x1 + bend},${y1} ${x2 - bend},${y2} ${x2},${y2}`;
}

function describe(item: Item, threads: Thread[]) {
  if (item.kind === "commit") return `Commit: ${item.commit.subject}`;
  const thread = threads.find(({ id }) => id === item.entry.threadId);
  const author = item.entry.author === "You" ? "You" : item.entry.author;
  return `${author} in ${thread?.title ?? `thread ${item.entry.threadId}`}: ${item.entry.text.slice(0, 120)}`;
}

function Mark({ item, color, selected }: { item: Item; color: string; selected: boolean }) {
  const ring = selected ? <circle r={10} fill="none" stroke="var(--ring)" strokeWidth={1.5} /> : null;
  if (item.kind === "commit") {
    return (
      <>
        {ring}
        <circle r={5.5} fill={color} stroke="var(--background)" strokeWidth={2} />
      </>
    );
  }
  const { kind, author } = item.entry;
  if (kind === "checkpoint") {
    return (
      <>
        {ring}
        <rect x={-5} y={-5} width={10} height={10} transform="rotate(45)" fill="var(--background)" stroke={color} strokeWidth={2} />
      </>
    );
  }
  if (kind === "notice") return <circle r={2.5} fill="var(--muted-foreground)" />;
  return (
    <>
      {ring}
      <rect
        x={-5}
        y={-5}
        width={10}
        height={10}
        rx={author === "You" ? 5 : 2.5}
        fill="var(--background)"
        stroke={color}
        strokeWidth={2}
      />
    </>
  );
}

function LaneLabel({
  row,
  index,
  sessions,
  current,
  root,
}: {
  row: Row;
  index: number;
  sessions: Session[];
  current: boolean;
  root: string;
}) {
  const working = sessions.filter((session) => session.lane === row.path && session.endedAt === null);
  const lane = row.lane;
  const place = row.path === null ? "no worktree" : row.path === root ? "main worktree" : folderName(row.path);
  return (
    <div className="flex flex-col justify-center gap-1 border-b pr-3 pl-4 last:border-b-0" style={{ height: rowHeight }}>
      <span className="flex min-w-0 items-center gap-2 text-[13px]">
        <i className="size-2 shrink-0 rounded-full" style={{ background: laneColor(index) }} />
        <span className="truncate font-medium" title={row.path ?? undefined}>
          {row.branch ?? (lane ? "detached" : place)}
        </span>
        {current && (
          <span className="shrink-0 rounded-md bg-foreground/8 px-1.5 py-0.5 text-[11px] leading-none text-muted-foreground">
            This thread
          </span>
        )}
        <span className="ml-auto flex shrink-0 items-center gap-1">
          {working.map((session) => (
            <span key={session.id} className="relative" title={`${session.agent} is working here`}>
              <AgentLogo name={session.agent} className="size-3.5" />
              <i className="absolute -top-0.5 -right-0.5 size-1.5 animate-pulse rounded-full bg-(--running)" />
            </span>
          ))}
        </span>
      </span>
      <span className="flex gap-2 truncate pl-4 text-xs text-muted-foreground tabular-nums">
        {lane && row.branch && <span className="truncate">{place}</span>}
        {lane && lane.ahead + lane.behind > 0 && (
          <span title={`${lane.ahead} commits ahead of and ${lane.behind} behind the base branch`}>
            ↑{lane.ahead} ↓{lane.behind}
          </span>
        )}
        {lane && lane.changed.length > 0 && <span>{lane.changed.length} uncommitted</span>}
      </span>
    </div>
  );
}

function Attention({ view }: { view: ProjectView }) {
  const git = view.git;
  if (!git) return null;
  const name = (index: number) => git.lanes[index]?.branch ?? folderName(git.lanes[index]?.path ?? "detached");
  const working = new Set(view.sessions.filter((session) => session.endedAt === null).map((session) => session.lane));
  const notes = [
    ...git.overlaps.map(({ file, lanes }) => `${file} is changed in ${lanes.map(name).join(" and ")}`),
    ...git.lanes.flatMap((lane, index) =>
      lane.path && lane.changed.length && !working.has(lane.path)
        ? [`${name(index)} has ${lane.changed.length} uncommitted files and nobody is working there`]
        : [],
    ),
  ];
  if (!notes.length) return null;
  return (
    <section aria-label="Needs attention" className="rounded-xl border px-4 py-3 text-[13px]">
      <h3 className="mb-2 flex items-center gap-2 font-medium">
        <TriangleAlert className="size-4 text-(--running)" />
        Needs attention
      </h3>
      <ul className="grid gap-1 text-muted-foreground">
        {notes.slice(0, 8).map((note) => (
          <li key={note} className="[overflow-wrap:anywhere]">
            {note}
          </li>
        ))}
        {notes.length > 8 && <li>And {notes.length - 8} more</li>}
      </ul>
    </section>
  );
}

function Details({ item, threads, rows }: { item: Item; threads: Thread[]; rows: Row[] }) {
  const lane = rows[item.row];
  const where = lane?.branch ?? folderName(lane?.path ?? "");
  if (item.kind === "commit") {
    const { sha, subject, author, date } = item.commit;
    return (
      <div className="grid gap-1 text-[13px]">
        <p className="font-medium [overflow-wrap:anywhere]">{subject}</p>
        <p className="text-xs text-muted-foreground">
          <code className="font-mono">{sha.slice(0, 8)}</code> on {where} by {author}, {ago(date)} ago
        </p>
      </div>
    );
  }
  const { entry } = item;
  const thread = threads.find(({ id }) => id === entry.threadId);
  return (
    <div className="grid gap-1.5 text-[13px]">
      <p className="flex items-center gap-2">
        <AgentLogo name={entry.author} />
        <span className="font-medium">{entry.author}</span>
        <span className="text-muted-foreground">
          {entry.kind === "checkpoint" ? "summed up the board" : entry.to ? `to ${entry.to}` : ""}
        </span>
        <time className="ml-auto text-xs text-muted-foreground" dateTime={entry.createdAt}>
          {time(entry.createdAt)}
        </time>
      </p>
      <p className="max-h-48 overflow-y-auto leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]">{entry.text}</p>
      <p className="text-xs text-muted-foreground">
        In <a className="underline underline-offset-2" href={`#/${entry.threadId}`}>{thread?.title ?? `thread ${entry.threadId}`}</a>
        {where && `, ${where}`}
      </p>
    </div>
  );
}

function Legend() {
  const swatch = (child: ReactNode) => (
    <svg width={14} height={14} viewBox="-7 -7 14 14" aria-hidden>
      {child}
    </svg>
  );
  const stroke = { fill: "var(--background)", stroke: "var(--muted-foreground)", strokeWidth: 2 };
  return (
    <p className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
      <span className="flex items-center gap-1.5">{swatch(<circle r={5} fill="var(--muted-foreground)" />)}Commit</span>
      <span className="flex items-center gap-1.5">{swatch(<rect x={-4.5} y={-4.5} width={9} height={9} rx={2} {...stroke} />)}Agent message</span>
      <span className="flex items-center gap-1.5">{swatch(<rect x={-4.5} y={-4.5} width={9} height={9} rx={4.5} {...stroke} />)}Your message</span>
      <span className="flex items-center gap-1.5">
        {swatch(<rect x={-4} y={-4} width={8} height={8} transform="rotate(45)" {...stroke} />)}Checkpoint
      </span>
    </p>
  );
}

export function ProjectGraph({ thread, threads }: { thread: Thread; threads: Thread[] }) {
  const { view, offline } = useProjectView(thread.projectId!);
  const graph = useMemo(() => (view ? layout(view, threads) : null), [view, threads]);
  const [selected, setSelected] = useState<string | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const following = useRef(true);

  useLayoutEffect(() => {
    const element = scroller.current;
    if (element && following.current) element.scrollLeft = element.scrollWidth;
  }, [graph?.width]);
  useEffect(() => setSelected(null), [thread.projectId]);

  if (!view || !graph) {
    return <p className="m-auto text-sm text-muted-foreground">{offline ? "Can’t reach the server. Retrying…" : "Loading the project…"}</p>;
  }
  const chosen = graph.items.find((item) => item.key === selected);
  const select = (key: string) => setSelected(key === selected ? null : key);
  const onKey = (event: KeyboardEvent, key: string) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    select(key);
  };
  const height = graph.rows.length * rowHeight;

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-5 pb-5">
      <div className="flex items-baseline gap-3">
        <h2 className="text-[15px] font-medium">{view.project.name}</h2>
        <span className="truncate text-xs text-muted-foreground" title={view.project.root}>
          {view.git ? `${view.git.lanes.length} lanes, based on ${view.git.base ?? "no branch"}` : "Not a git repository"}
        </span>
        {offline && <span className="ml-auto text-xs text-destructive">Reconnecting…</span>}
      </div>
      <Attention view={view} />
      {graph.rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">Nothing has happened in this project yet.</p>
      ) : (
        <div className="flex overflow-hidden rounded-xl border">
          <div className="w-60 shrink-0 border-r bg-(--panel)">
            {graph.rows.map((row, index) => (
              <LaneLabel
                key={row.key}
                row={row}
                index={index}
                sessions={view.sessions}
                current={row.path === thread.lane}
                root={view.project.root}
              />
            ))}
          </div>
          <div
            ref={scroller}
            className="min-w-0 flex-1 overflow-x-auto"
            onScroll={(event) => {
              const element = event.currentTarget;
              following.current = element.scrollLeft + element.clientWidth >= element.scrollWidth - 4;
            }}
          >
            <svg width={Math.max(graph.width, 200)} height={height} role="group" aria-label="Project activity by lane">
              {graph.rows.map((row, index) => (
                <line key={row.key} x1={0} x2="100%" y1={(index + 1) * rowHeight} y2={(index + 1) * rowHeight} stroke="var(--border)" />
              ))}
              {graph.spans.map((span, row) => {
                if (!span) return null;
                const lane = graph.rows[row]?.lane;
                const start = lane?.fork && !graph.items.some((item) => item.key === lane.fork) ? 0 : graph.x(span.from);
                return (
                  <line
                    key={`span-${row}`}
                    x1={start}
                    x2={graph.x(span.to)}
                    y1={graph.y(row)}
                    y2={graph.y(row)}
                    stroke={laneColor(row)}
                    strokeWidth={2}
                    strokeOpacity={0.55}
                  />
                );
              })}
              {graph.links.map((link) => (
                <path key={link.key} d={curve(link.from, link.to)} fill="none" stroke="var(--muted-foreground)" strokeOpacity={0.5} strokeWidth={1.5} />
              ))}
              {graph.items.map((item, index) => {
                const label = describe(item, threads);
                return (
                  <g
                    key={item.key}
                    transform={`translate(${graph.x(index)},${graph.y(item.row)})`}
                    role="button"
                    tabIndex={0}
                    aria-label={label}
                    aria-pressed={item.key === selected}
                    className="cursor-pointer outline-none [&:focus-visible_circle,&:focus-visible_rect]:stroke-(--ring)"
                    onClick={() => select(item.key)}
                    onKeyDown={(event) => onKey(event, item.key)}
                  >
                    <title>{label}</title>
                    <rect x={-columnWidth / 2} y={-rowHeight / 2} width={columnWidth} height={rowHeight} fill="transparent" />
                    <Mark item={item} color={laneColor(item.row)} selected={item.key === selected} />
                  </g>
                );
              })}
            </svg>
          </div>
        </div>
      )}
      <Legend />
      {chosen && (
        <section aria-label="Selected item" className="rounded-xl border px-4 py-3">
          <Details item={chosen} threads={threads} rows={graph.rows} />
        </section>
      )}
    </div>
  );
}
