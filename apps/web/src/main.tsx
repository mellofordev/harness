import type { Project, Session } from "@harness/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ArrowLeft, Gauge, LucideProvider, Menu, PanelLeft, PanelRight } from "lucide-react";
import { useEffect, useState, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { isActive, pathTo, useConnectionToast, useLiveUpdates, useMessages, useOverview, useSelectedSession } from "@/lib/api";
import { Board } from "@/components/board";
import { Conversation } from "@/components/conversation";
import { Composer } from "@/components/composer";
import { FolderMenu } from "@/components/folder-picker";
import { Action } from "@/components/controls";
import { EventLog } from "@/components/event-log";
import { Sidebar } from "@/components/sidebar";
import { UsagePanel } from "@/components/usage-panel";
import { folderName } from "@/lib/format";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { Toaster } from "@/components/ui/toaster";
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

function NewSession({ projects }: { projects: Project[] }) {
  const [folder, setFolder] = useState<string | null>(null);
  const recent = projects
    .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .map((project) => project.folder)
    .slice(0, 6);
  return (
    <div className="column m-auto grid justify-items-center gap-8 pb-[12dvh]">
      <h1 className="text-center text-3xl font-medium tracking-tight text-balance">
        {folder ? (
          <>
            What should we work out in <span className="font-semibold">{folderName(folder)}</span>?
          </>
        ) : (
          "What should we work out?"
        )}
      </h1>
      <div className="grid w-full justify-items-start gap-2">
        <Composer target={{ folder }} placeholder="Describe the outcome you want" />
        <FolderMenu folder={folder} recent={recent} onChange={setFolder} />
      </div>
    </div>
  );
}

type View = "chat" | "log";

const viewNames: Record<View, string> = { chat: "Chat", log: "Log" };

const views: View[] = ["chat", "log"];

function ViewSwitch({ view, onChange }: { view: View; onChange: (view: View) => void }) {
  const index = views.indexOf(view);
  return (
    <div
      role="tablist"
      aria-label="View"
      className="relative grid shrink-0 rounded-lg bg-muted p-0.5 text-[13px]"
      style={{ gridTemplateColumns: `repeat(${views.length}, minmax(0, 1fr))` }}
    >
      <span
        aria-hidden
        className="absolute inset-y-0.5 left-0.5 rounded-md bg-background shadow-sm transition-transform duration-200 ease-(--ease-out)"
        style={{ width: `calc((100% - 4px) / ${views.length})`, transform: `translateX(${index * 100}%)` }}
      />
      {views.map((option) => (
        <button
          key={option}
          type="button"
          role="tab"
          aria-selected={view === option}
          className="press relative rounded-md px-3 py-1 text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring aria-selected:text-foreground"
          onClick={() => onChange(option)}
        >
          {viewNames[option]}
        </button>
      ))}
    </div>
  );
}

function SessionView({
  session,
  sessions,
  view,
  wide,
  boardOpen,
  setBoardOpen,
}: {
  session: Session;
  sessions: Session[];
  view: View;
  wide: boolean;
  boardOpen: boolean;
  setBoardOpen: (open: boolean) => void;
}) {
  const messages = useMessages(session.id).data ?? [];
  const opened = sessions.filter(({ openedFrom }) => openedFrom === session.id);
  const board = <Board messages={messages} session={session} sessions={sessions} />;
  return (
    <div className="flex min-h-0 flex-1">
      <div className="flex min-w-0 flex-1 flex-col">
        {view === "log" ? (
          <div className="view-enter flex min-h-0 flex-1 flex-col">
            <EventLog messages={messages} />
          </div>
        ) : (
          <>
            <Conversation messages={messages} opened={opened} status={session.status} />
            <div className="column pb-5">
              <Composer
                target={{ sessionId: session.id }}
                placeholder="Steer the agents or ask how it’s going"
                running={isActive(session)}
              />
            </div>
          </>
        )}
      </div>
      {wide ? (
        boardOpen && (
          <aside className="w-90 shrink-0 pr-3 pb-3 xl:w-100">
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
  const { data } = useOverview();
  const sessionId = useSelectedSession();
  const { offline } = useLiveUpdates(sessionId);
  useConnectionToast(offline);
  const { projects = [], sessions = [] } = data ?? {};
  const session = sessions.find(({ id }) => id === sessionId);
  const parent = sessions.find(({ id }) => id === session?.openedFrom);
  const project = projects.find(({ id }) => id === session?.projectId);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [menuOpen, setMenuOpen] = useState(false);
  const [boardOpen, setBoardOpen] = useState(wideScreen.matches);
  const [view, setView] = useState<View>("chat");
  const [usageOpen, setUsageOpen] = useState(false);
  const wide = useWideScreen();
  useEffect(() => setMenuOpen(false), [sessionId]);

  const sidebar = <Sidebar projects={projects} sessions={sessions} selected={sessionId} />;
  return (
    <div className="flex h-dvh overflow-hidden">
      {sidebarOpen && <aside className="hidden w-68 shrink-0 border-r bg-sidebar md:block">{sidebar}</aside>}
      <Sheet open={menuOpen} onOpenChange={setMenuOpen}>
        <SheetContent side="left" className="max-w-72 gap-0 bg-sidebar p-0">
          <SheetTitle className="sr-only">Sessions</SheetTitle>
          {sidebar}
        </SheetContent>
      </Sheet>
      {project && (
        <Sheet open={usageOpen} onOpenChange={setUsageOpen}>
          <SheetContent className="gap-5 p-6 sm:max-w-md">
            <UsagePanel project={project} sessions={sessions} />
          </SheetContent>
        </Sheet>
      )}
      <main className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-13 shrink-0 items-center gap-3 px-3">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <Action
              label={sidebarOpen ? "Hide sidebar" : "Show sidebar"}
              className="hidden text-muted-foreground md:inline-flex"
              onClick={() => setSidebarOpen(!sidebarOpen)}
            >
              <PanelLeft />
            </Action>
            <Action label="Show sessions" className="text-muted-foreground md:hidden" onClick={() => setMenuOpen(true)}>
              <Menu />
            </Action>
            {parent ? (
              <span className="flex shrink-0 gap-2 text-sm text-muted-foreground sm:max-w-[45%]">
                <a
                  href={pathTo(parent.id)}
                  title={parent.title}
                  className="min-w-0 truncate rounded outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <ArrowLeft className="sm:hidden" aria-label="Back to the session this was opened from" />
                  <span className="hidden sm:inline">{parent.title}</span>
                </a>
                <span className="hidden sm:inline">/</span>
              </span>
            ) : (
              project && (
                <span className="hidden shrink-0 gap-2 text-sm text-muted-foreground sm:flex" title={project.folder}>
                  <span className="max-w-32 truncate">{project.name}</span>/
                </span>
              )
            )}
            <span className="min-w-0 truncate text-sm font-medium" title={session?.title}>
              {session?.title ?? (sessionId === null ? "New session" : "")}
            </span>
          </div>
          {session && (
            <div className="flex shrink-0 items-center gap-1.5">
              <ViewSwitch view={view} onChange={setView} />
              <Action label="Token usage" className="text-muted-foreground" onClick={() => setUsageOpen(true)}>
                <Gauge />
              </Action>
              <Action
                label={boardOpen ? "Hide message board" : "Show message board"}
                className={boardOpen ? "text-foreground" : "text-muted-foreground"}
                onClick={() => setBoardOpen(!boardOpen)}
              >
                <PanelRight />
              </Action>
            </div>
          )}
        </header>
        {session ? (
          <SessionView
            key={session.id}
            session={session}
            sessions={sessions}
            view={view}
            wide={wide}
            boardOpen={boardOpen}
            setBoardOpen={setBoardOpen}
          />
        ) : sessionId === null ? (
          <NewSession projects={projects} />
        ) : (
          data && <p className="m-auto text-sm text-muted-foreground">This session doesn’t exist.</p>
        )}
      </main>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <QueryClientProvider client={queries}>
    <LucideProvider size={16} strokeWidth={1.5} absoluteStrokeWidth>
      <TooltipProvider delay={400}>
        <App />
        <Toaster />
      </TooltipProvider>
    </LucideProvider>
  </QueryClientProvider>,
);
