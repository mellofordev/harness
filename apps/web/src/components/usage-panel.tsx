import type { ProjectUsageRow, Thread } from "@harness/contracts";
import { AgentLogo } from "@/components/agent-logo";
import { SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { useProjectUsage } from "@/lib/api";

const compact = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });
const exact = new Intl.NumberFormat();

const total = (row: Pick<ProjectUsageRow, "input" | "output" | "cacheRead" | "cacheWrite">) =>
  row.input + row.output + row.cacheRead + row.cacheWrite;

type Group = { key: string; label: string; agent?: string; detail: string; tokens: number; rows: ProjectUsageRow[] };

function group(rows: ProjectUsageRow[], key: (row: ProjectUsageRow) => string, describe: (rows: ProjectUsageRow[]) => Omit<Group, "key" | "tokens" | "rows">) {
  const groups = new Map<string, ProjectUsageRow[]>();
  for (const row of rows) groups.set(key(row), [...(groups.get(key(row)) ?? []), row]);
  return [...groups.entries()]
    .map(([name, members]) => ({ key: name, tokens: members.reduce((sum, row) => sum + total(row), 0), rows: members, ...describe(members) }))
    .toSorted((a, b) => b.tokens - a.tokens);
}

function sum(rows: ProjectUsageRow[], field: "input" | "output" | "cacheRead" | "cacheWrite" | "requests") {
  return rows.reduce((value, row) => value + row[field], 0);
}

function Bars({ title, groups }: { title: string; groups: Group[] }) {
  const largest = Math.max(...groups.map((item) => item.tokens), 1);
  return (
    <section className="grid gap-2">
      <h3 className="text-xs font-medium text-muted-foreground">{title}</h3>
      <ul className="grid gap-2.5">
        {groups.map((item) => (
          <li
            key={item.key}
            className="grid gap-1"
            title={`${exact.format(item.tokens)} tokens: ${exact.format(sum(item.rows, "input"))} input, ${exact.format(sum(item.rows, "cacheRead"))} cache read, ${exact.format(sum(item.rows, "cacheWrite"))} cache write, ${exact.format(sum(item.rows, "output"))} output`}
          >
            <span className="flex items-baseline gap-2 text-[13px]">
              {item.agent && <AgentLogo name={item.agent} className="size-3.5 self-center" />}
              <span className="min-w-0 truncate">{item.label}</span>
              <span className="ml-auto shrink-0 text-muted-foreground tabular-nums">{compact.format(item.tokens)}</span>
            </span>
            <span className="h-1.5 rounded-full bg-muted">
              <span
                className="block h-full rounded-full bg-(--lane-0)"
                style={{ width: `${Math.max((item.tokens / largest) * 100, 1.5)}%` }}
              />
            </span>
            <span className="text-xs text-muted-foreground">{item.detail}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function UsagePanel({ projectId, threads, current }: { projectId: number; threads: Thread[]; current: number }) {
  const { data, isPending } = useProjectUsage(projectId, true);
  const rows = data ?? [];
  const tokens = rows.reduce((value, row) => value + total(row), 0);
  const cached = sum(rows, "cacheRead");
  const titles = new Map(threads.map((thread) => [thread.id, thread.title]));
  const byModel = group(
    rows,
    (row) => `${row.agent}:${row.model ?? "default"}`,
    (members) => {
      const checkpoints = members.filter((row) => row.purpose === "checkpoint").reduce((value, row) => value + total(row), 0);
      return {
        label: `${members[0]!.agent} · ${members[0]!.model ?? "default model"}`,
        agent: members[0]!.agent,
        detail: `${exact.format(sum(members, "requests"))} requests${checkpoints ? ` · ${compact.format(checkpoints)} on summaries` : ""}`,
      };
    },
  );
  const byThread = group(
    rows,
    (row) => String(row.threadId),
    (members) => ({
      label: `${members[0]!.threadId === current ? "This thread · " : ""}${titles.get(members[0]!.threadId) ?? `Thread ${members[0]!.threadId}`}`,
      detail: `${exact.format(sum(members, "requests"))} requests`,
    }),
  );
  return (
    <>
      <header className="grid gap-1 pr-8">
        <SheetTitle className="text-[15px] font-medium">Token usage</SheetTitle>
        <SheetDescription>Every thread in this project, including summaries.</SheetDescription>
      </header>
      {isPending ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">No usage recorded yet.</p>
      ) : (
        <div className="grid min-h-0 flex-1 content-start gap-6 overflow-y-auto pr-1">
          <dl className="grid grid-cols-3 gap-2">
            {[
              { name: "Tokens", value: compact.format(tokens) },
              { name: "Requests", value: exact.format(sum(rows, "requests")) },
              { name: "From cache", value: `${Math.round((cached / Math.max(tokens, 1)) * 100)}%` },
            ].map((stat) => (
              <div key={stat.name} className="grid gap-0.5 rounded-lg bg-muted/60 px-3 py-2.5">
                <dt className="text-xs text-muted-foreground">{stat.name}</dt>
                <dd className="text-lg font-semibold tabular-nums">{stat.value}</dd>
              </div>
            ))}
          </dl>
          <Bars title="By agent and model" groups={byModel} />
          <Bars title="By thread" groups={byThread} />
        </div>
      )}
    </>
  );
}
