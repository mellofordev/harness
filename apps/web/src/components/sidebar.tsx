import type { Thread } from "@harness/contracts";
import { Moon, Search, SquarePen, Sun } from "lucide-react";
import { useState } from "react";
import { isRunning, openThread } from "@/lib/api";
import { ago, folderName } from "@/lib/format";
import { AgentLogo } from "./agent-logo";
import { Action } from "./controls";

function ThreadRow({ thread, selected }: { thread: Thread; selected: boolean }) {
  const running = isRunning(thread);
  const failed = !running && thread.agents.some((agent) => agent.state === "error");
  return (
    <a
      href={`#/${thread.id}`}
      aria-current={selected ? "page" : undefined}
      className="block rounded-lg px-3 py-2.5 outline-none transition-colors duration-150 hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring aria-[current]:bg-muted"
    >
      <span className="flex items-center gap-2 text-xs text-muted-foreground">
        <span className="truncate" title={thread.folder}>
          {folderName(thread.folder)}
        </span>
        <span className="ml-auto shrink-0 tabular-nums">{ago(thread.updatedAt)}</span>
      </span>
      <span className="mt-1 flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-sm">{thread.title}</span>
        {failed && <span className="shrink-0 text-xs text-destructive">Stopped</span>}
        {running && <i className="size-1.5 shrink-0 animate-pulse rounded-full bg-(--running)" title="Working" />}
        {thread.lead && <AgentLogo name={thread.lead} className="size-3.5" />}
      </span>
    </a>
  );
}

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

export function Sidebar({ threads, selected }: { threads: Thread[]; selected: number | null }) {
  const [search, setSearch] = useState("");
  const term = search.trim().toLowerCase();
  const visible = threads.filter((thread) => thread.title.toLowerCase().includes(term));
  return (
    <nav className="flex h-full flex-col" aria-label="Threads">
      <div className="flex h-13 shrink-0 items-center px-5 text-[15px] font-semibold tracking-tight">
        Harness
      </div>
      <div className="flex items-center gap-2 pr-2.5 pb-2 pl-5">
        <Search className="size-4 shrink-0 text-muted-foreground" />
        <input
          type="search"
          aria-label="Search threads"
          placeholder="Search"
          className="min-w-0 flex-1 bg-transparent py-1 text-sm outline-none placeholder:text-muted-foreground"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />
        <Action label="New thread" onClick={() => openThread(null)}>
          <SquarePen />
        </Action>
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto px-2 py-1">
        {visible.map((thread) => (
          <ThreadRow key={thread.id} thread={thread} selected={thread.id === selected} />
        ))}
        {visible.length === 0 && (
          <p className="px-3 py-2 text-[13px] text-muted-foreground">
            {term ? "No matching threads." : "Your threads will show up here."}
          </p>
        )}
      </div>
      <div className="px-2.5 py-2">
        <ThemeToggle />
      </div>
    </nav>
  );
}
