import type { Thread } from "@harness/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Menu, PanelLeft, PanelRight } from "lucide-react";
import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { isRunning, useEntries, useLiveUpdates, useThreadId, useThreads } from "@/lib/api";
import { Board } from "@/components/board";
import { Conversation } from "@/components/conversation";
import { Composer } from "@/components/composer";
import { FolderMenu, useChosenFolder } from "@/components/folder-picker";
import { Action } from "@/components/controls";
import { ProjectGraph } from "@/components/project-graph";
import { Sidebar } from "@/components/sidebar";
import { folderName } from "@/lib/format";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { TooltipProvider } from "@/components/ui/tooltip";
import "./style.css";

const queries = new QueryClient();

const wideScreen = window.matchMedia("(min-width: 1024px)");
function useWideScreen() {
  return useSyncExternalStore(
    (listener) => {
      wideScreen.addEventListener("change", listener);
      return () => wideScreen.removeEventListener("change", listener);
    },
    () => wideScreen.matches,
  );
}

function NewThread({ threads }: { threads: Thread[] }) {
  const [folder, setFolder] = useChosenFolder();
  const recent = [...new Set(threads.map((thread) => thread.folder))].slice(0, 6);
  return (
    <div className="column m-auto grid justify-items-center gap-8 pb-[12dvh]">
      <h1 className="text-center text-3xl font-medium tracking-tight text-balance">
        {folder ? (
          <>
            What should we build in <span className="font-semibold">{folderName(folder)}</span>?
          </>
        ) : (
          "What should we build?"
        )}
      </h1>
      <div className="w-full">
        <Composer folder={folder} placeholder="Describe a task" />
        <FolderMenu folder={folder} recent={recent} onChange={setFolder} />
      </div>
    </div>
  );
}

type View = "chat" | "project";

function ViewSwitch({ view, onChange }: { view: View; onChange: (view: View) => void }) {
  return (
    <div role="tablist" aria-label="View" className="flex shrink-0 rounded-lg bg-muted p-0.5 text-[13px]">
      {(["chat", "project"] as const).map((option) => (
        <button
          key={option}
          type="button"
          role="tab"
          aria-selected={view === option}
          className="rounded-md px-2.5 py-1 text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring aria-selected:bg-background aria-selected:text-foreground aria-selected:shadow-sm"
          onClick={() => onChange(option)}
        >
          {option === "chat" ? "Chat" : "Project"}
        </button>
      ))}
    </div>
  );
}

function ThreadView({
  thread,
  threads,
  view,
  header,
  wide,
  boardOpen,
  setBoardOpen,
}: {
  thread: Thread;
  threads: Thread[];
  view: View;
  header: ReactNode;
  wide: boolean;
  boardOpen: boolean;
  setBoardOpen: (open: boolean) => void;
}) {
  const entries = useEntries(thread.id);
  const running = isRunning(thread);
  const board = (
    <Board
      entries={entries.data ?? []}
      thread={thread}
      onClose={wide ? () => setBoardOpen(false) : undefined}
    />
  );
  return (
    <div className="flex min-h-0 flex-1">
      <div className="flex min-w-0 flex-1 flex-col">
        {header}
        {view === "project" && thread.projectId !== null ? (
          <ProjectGraph thread={thread} threads={threads} />
        ) : (
          <>
            {entries.data ? (
              <Conversation entries={entries.data} running={running} />
            ) : (
              <div className="flex-1" />
            )}
            <div className="column pb-5">
              <Composer
                thread={thread}
                placeholder={thread.lead ? `Message ${thread.lead}` : "Message the agents"}
              />
            </div>
          </>
        )}
      </div>
      {wide ? (
        boardOpen && (
          <aside className="w-90 shrink-0 py-3 pr-3 xl:w-100">
            <div className="h-full overflow-hidden rounded-2xl border bg-(--panel)">{board}</div>
          </aside>
        )
      ) : (
        <Sheet open={boardOpen} onOpenChange={setBoardOpen}>
          <SheetContent side="right" className="gap-0 bg-background p-0 data-[side=right]:w-full sm:max-w-md">
            <SheetTitle className="sr-only">Message board</SheetTitle>
            {board}
          </SheetContent>
        </Sheet>
      )}
    </div>
  );
}

function App() {
  const threads = useThreads();
  const threadId = useThreadId();
  const { offline } = useLiveUpdates(threadId);
  const thread = threads.data?.find(({ id }) => id === threadId);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [menuOpen, setMenuOpen] = useState(false);
  const [boardOpen, setBoardOpen] = useState(wideScreen.matches);
  const [view, setView] = useState<View>("chat");
  const wide = useWideScreen();
  useEffect(() => setMenuOpen(false), [threadId]);

  const sidebar = <Sidebar threads={threads.data ?? []} selected={threadId} />;
  const header = (
    <>
      <header className="grid h-13 shrink-0 grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-3 px-3">
        <div className="flex min-w-0 items-center gap-2">
          <Action
            label={sidebarOpen ? "Hide sidebar" : "Show sidebar"}
            className="hidden text-muted-foreground md:inline-flex"
            onClick={() => setSidebarOpen(!sidebarOpen)}
          >
            <PanelLeft />
          </Action>
          <Action
            label="Show threads"
            className="text-muted-foreground md:hidden"
            onClick={() => setMenuOpen(true)}
          >
            <Menu />
          </Action>
          {thread && (
            <span className="hidden shrink-0 gap-2 text-sm text-muted-foreground sm:flex" title={thread.folder}>
              <span className="max-w-32 truncate">{folderName(thread.folder)}</span>/
            </span>
          )}
          <span className="min-w-0 truncate text-sm font-medium" title={thread?.title}>
            {thread?.title ?? (threadId === null ? "New thread" : "")}
          </span>
        </div>
        <div>{thread && thread.projectId !== null && <ViewSwitch view={view} onChange={setView} />}</div>
        <div className="flex justify-end">
          {thread && !(wide && boardOpen) && (
            <Action
              label="Show message board"
              className="text-muted-foreground"
              onClick={() => setBoardOpen(true)}
            >
              <PanelRight />
            </Action>
          )}
        </div>
      </header>
      {offline && (
        <p role="alert" className="px-5 py-2 text-sm text-destructive">
          Can’t reach the server. Retrying…
        </p>
      )}
    </>
  );
  return (
    <div className="flex h-dvh overflow-hidden">
      {sidebarOpen && (
        <aside className="hidden w-68 shrink-0 border-r bg-sidebar md:block">{sidebar}</aside>
      )}
      <Sheet open={menuOpen} onOpenChange={setMenuOpen}>
        <SheetContent side="left" className="max-w-72 gap-0 bg-sidebar p-0">
          <SheetTitle className="sr-only">Threads</SheetTitle>
          {sidebar}
        </SheetContent>
      </Sheet>
      <main className="flex min-w-0 flex-1 flex-col">
        {thread ? (
          <ThreadView
            key={thread.id}
            thread={thread}
            threads={threads.data ?? []}
            view={view}
            header={header}
            wide={wide}
            boardOpen={boardOpen}
            setBoardOpen={setBoardOpen}
          />
        ) : (
          <>
            {header}
            {threadId === null ? (
              <NewThread threads={threads.data ?? []} />
            ) : (
              threads.data && <p className="m-auto text-sm text-muted-foreground">This thread doesn’t exist.</p>
            )}
          </>
        )}
      </main>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <QueryClientProvider client={queries}>
    <TooltipProvider delay={400}>
      <App />
    </TooltipProvider>
  </QueryClientProvider>,
);
