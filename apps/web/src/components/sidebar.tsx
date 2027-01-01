import type { Project, Session } from "@harness/contracts";
import { MessagesSquare, Moon, Search, SquarePen, Sun } from "lucide-react";
import { useState } from "react";
import { isActive, openedFrom, pathTo } from "@/lib/api";
import { ago } from "@/lib/format";
import { Action } from "./controls";
import { AgentKinds, StatusIcon } from "./session-card";

function OpenedRow({ session, selected }: { session: Session; selected: boolean }) {
  return (
    <a
      href={pathTo(session.id)}
      aria-current={selected ? "page" : undefined}
      title={session.title}
      className="flex items-center gap-2 rounded-lg px-3 py-1.5 text-[13px] text-muted-foreground outline-none transition-colors duration-150 hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring aria-[current]:bg-muted aria-[current]:text-foreground"
    >
      <span className="min-w-0 flex-1 truncate">{session.title}</span>
      <StatusIcon status={session.status} />
    </a>
  );
}

function SessionRow({
  session,
  project,
  opened,
  selected,
}: {
  session: Session;
  project: Project | undefined;
  opened: Session[];
  selected: number | null;
}) {
  const open = session.id === selected || opened.some(({ id }) => id === selected);
  return (
    <div>
      <a
        href={pathTo(session.id)}
        aria-current={session.id === selected ? "page" : undefined}
        className="block rounded-lg px-3 py-2.5 outline-none transition-colors duration-150 hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring aria-[current]:bg-muted"
      >
        <span className="flex items-center gap-2 text-xs text-muted-foreground">
          <span className="truncate" title={project?.folder}>
            {project?.name}
          </span>
          <span className="ml-auto shrink-0 tabular-nums">{ago(lastUpdate(session, opened))}</span>
        </span>
        <span className="mt-1 flex items-center gap-2">
          <span className="min-w-0 flex-1 truncate text-sm">{session.title}</span>
          {session.status === "stopped" && <span className="shrink-0 text-xs text-muted-foreground">Stopped</span>}
          {[session, ...opened].some(isActive) && <StatusIcon status="working" />}
          {opened.length > 0 && !open && (
            <span className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground tabular-nums" title="Sessions opened from this one">
              <MessagesSquare className="size-3.5" />
              {opened.length}
            </span>
          )}
          <AgentKinds session={session} />
        </span>
      </a>
      {open && opened.length > 0 && (
        <div className="mt-0.5 ml-4 flex min-w-0 flex-col gap-0.5 border-l pl-1.5">
          {opened.map((session) => (
            <OpenedRow key={session.id} session={session} selected={session.id === selected} />
          ))}
        </div>
      )}
    </div>
  );
}

const lastUpdate = (session: Session, opened: Session[]) =>
  [session, ...opened].map(({ updatedAt }) => updatedAt).toSorted().at(-1)!;

function ThemeToggle() {
  const [dark, setDark] = useState(document.documentElement.classList.contains("dark"));
  return (
    <Action
      label={dark ? "Use light theme" : "Use dark theme"}
      className="text-muted-foreground"
      onClick={() => {
        document.documentElement.classList.toggle("dark", !dark);
        try {
          localStorage.setItem("harness.theme", dark ? "light" : "dark");
        } catch {}
        setDark(!dark);
      }}
    >
      {dark ? <Sun /> : <Moon />}
    </Action>
  );
}

export function Sidebar({ projects, sessions, selected }: { projects: Project[]; sessions: Session[]; selected: number | null }) {
  const [search, setSearch] = useState("");
  const term = search.trim().toLowerCase();
  const matches = (text = "") => text.toLowerCase().includes(term);
  const visible = sessions
    .filter((session) => session.openedFrom === null)
    .map((session) => ({
      session,
      opened: openedFrom(session.id, sessions),
      project: projects.find(({ id }) => id === session.projectId),
    }))
    .filter(({ session, opened, project }) => matches(project?.name) || [session, ...opened].some(({ title }) => matches(title)))
    .toSorted((a, b) => lastUpdate(b.session, b.opened).localeCompare(lastUpdate(a.session, a.opened)));
  return (
    <nav className="flex h-full flex-col" aria-label="Sessions">
      <div className="flex h-13 shrink-0 items-center px-5 text-[15px] font-semibold tracking-tight">Harness</div>
      <div className="flex items-center gap-2 pr-2.5 pb-2 pl-5">
        <Search className="size-4 shrink-0 text-muted-foreground" />
        <input
          type="search"
          aria-label="Search sessions"
          placeholder="Search"
          className="min-w-0 flex-1 bg-transparent py-1 text-sm outline-none placeholder:text-muted-foreground"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />
        <Action label="New session" onClick={() => (location.hash = "")}>
          <SquarePen />
        </Action>
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto px-2 py-1">
        {visible.map((row) => (
          <SessionRow key={row.session.id} {...row} selected={selected} />
        ))}
        {visible.length === 0 && (
          <p className="px-3 py-2 text-[13px] text-muted-foreground">{term ? "No matching sessions." : "Your sessions will show up here."}</p>
        )}
      </div>
      <div className="px-2.5 py-2">
        <ThemeToggle />
      </div>
    </nav>
  );
}
