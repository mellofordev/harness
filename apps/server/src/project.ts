import { agentNames, type AgentName } from "@harness/contracts";
import { format, isTalk, paged, readLimit } from "./board.ts";
import type { Session } from "./session.ts";
import type { SessionRow, Store } from "./store.ts";
import { shorten } from "./summaries.ts";

// What agents may open on their own. Each session runs its own agents, so without limits one
// request could use up a whole plan.
const workingLimit = 6;
const openedLimit = 12;
const listLimit = 20;
const requestLimit = 500;

export function titleFrom(text: string) {
  const line = text.split("\n")[0]!;
  return line.length > 80 ? `${line.slice(0, 80).replace(/\s+\S*$/, "")}…` : line;
}

// Connects the sessions of a project. Each board stays separate, and only messages, answers and
// compacted overviews pass between them.
export function createProjects(store: Store, find: (id: number) => Session, live: ReadonlyMap<number, Session>, installed: () => AgentName[]) {
  // With none installed, every agent is started so that the board says what is missing.
  const available = () => {
    const names = installed();
    return names.length ? names : [...agentNames];
  };
  const owing = (id: number) =>
    [...live.values()].filter(({ board: { state } }) => state.due?.session === id && !state.paused);
  const openedFrom = (id: number): Session[] =>
    [...live.values()]
      .filter((session) => session.board.state.openedFrom === id)
      .flatMap((session) => [session, ...openedFrom(session.id)]);
  const active = (session: Session) => session.running || session.waiting;

  function status({ id, state }: Pick<SessionRow, "id" | "state">) {
    const session = live.get(id);
    if (session?.running) return "working" as const;
    if (session?.waiting && !state.paused) return "waiting" as const;
    return state.answer !== null && !state.owesAnswer ? ("answered" as const) : ("stopped" as const);
  }

  const statusText = (row: SessionRow) =>
    ({ working: "working", waiting: "waiting for other sessions", answered: "answered", stopped: "stopped without an answer" })[status(row)];

  function overview(row: SessionRow, limit: number) {
    const { id, title, state } = row;
    const messages = store.messages(id);
    const request = messages.find(({ kind }) => kind === "chat")!;
    const header = `Session ${id} "${title}", ${statusText(row)}.\n${format({ ...request, text: shorten(request.text, requestLimit) })}`;
    if (status(row) === "answered") return `${header}\n\nAnswer: ${shorten(state.answer!, limit)}`;
    const checkpoint = messages.find((message) => message.id === state.checkpoint?.entryId);
    let budget = limit - (checkpoint?.text.length ?? 0);
    const recent: string[] = [];
    for (const message of messages.toReversed()) {
      if (!isTalk(message) || message === request || message.id <= (state.checkpoint?.through ?? 0)) continue;
      if ((budget -= message.text.length) < 0) break;
      recent.unshift(format(message));
    }
    return [
      header,
      checkpoint && `Checkpoint of messages up to #${state.checkpoint!.through}:\n${checkpoint.text}`,
      ...(recent.length ? ["Most recent messages:", ...recent] : []),
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  return {
    status,
    owed: (id: number) => owing(id).length > 0,

    start(projectId: number, text: string) {
      const { id } = store.createSession(projectId, titleFrom(text), { author: "You" });
      find(id).ask("You", text, { agents: available() });
      return id;
    },

    // What the user writes in a session also reaches the ones opened from it that are still working.
    reply(id: number, text: string) {
      const message = find(id).ask("You", text, { agents: available() });
      for (const session of openedFrom(id)) if (session.running) session.overhear(text, id);
      return message;
    },

    open(from: number, author: string, title: string, text: string) {
      const { projectId } = find(from);
      const working = [...live.values()].filter((session) => session.projectId === projectId && session.board.state.openedFrom && active(session));
      if (working.length >= workingLimit) return `Not opened. Agents already have ${workingLimit} sessions working. Wait until one answers.`;
      if (store.openedSinceRequest(projectId) >= openedLimit) {
        return `Not opened. Agents have opened ${openedLimit} sessions since the user last wrote. Finish with what you have.`;
      }
      const { id } = store.createSession(projectId, title, { author, openedFrom: from, due: { session: from, agent: author } });
      find(id).ask(author, text, { fromSession: from, agents: available() });
      return `Opened session ${id}. Its answer will wake you.`;
    },

    message(from: number, author: string, to: number, text: string) {
      const target = store.session(to);
      if (!target || to === from || target.projectId !== find(from).projectId) {
        return `There is no other session ${to} in this project. Find session numbers with read_sessions.`;
      }
      const session = find(to);
      if (target.state.paused) {
        session.receive(from, author, text);
        return `Sent to session ${to}, but the user stopped it, so nobody there will read this until the user writes again.`;
      }
      if (active(session)) {
        session.receive(from, author, text);
        return `Sent to session ${to} "${target.title}".`;
      }
      session.reopen(from, author, text);
      return `Sent to session ${to} "${target.title}", which had finished. Its answer will wake you.`;
    },

    deliver(to: { session: number; agent: string }, from: number, author: string, text: string) {
      find(to.session).hear(from, author, shorten(text), to.agent);
    },

    // Stops a session and whatever was opened from it.
    stop(id: number) {
      const opened = owing(id);
      find(id).stop();
      for (const session of opened) this.stop(session.id);
    },

    stopAll(projectId: number) {
      for (const session of live.values()) if (session.projectId === projectId) session.stop();
    },

    list(id: number) {
      const others = store.sessionsIn(find(id).projectId).filter((row) => row.id !== id);
      if (!others.length) return "";
      const lines = others.slice(-listLimit).map((row) => `${row.id} (${statusText(row)}) ${row.title}`);
      const hidden = others.length - lines.length;
      return ["Other sessions in this project:", hidden > 0 && `${hidden} older ones aren't shown.`, ...lines].filter(Boolean).join("\n");
    },

    // The project as seen from one of its sessions. Answers stand in for finished sessions, and
    // checkpoints with recent messages for the others.
    read(id: number, { session, after }: { session?: number; after?: number }) {
      const rows = store.sessionsIn(find(id).projectId);
      if (session !== undefined) {
        if (!rows.some((row) => row.id === session)) return `There is no session ${session} in this project.`;
        return paged(store.messages(session, after ?? 0).filter(isTalk), format, "read_sessions") || "No later messages.";
      }
      const others = rows.filter((row) => row.id !== id).slice(-listLimit);
      if (!others.length) return "This is the only session in the project.";
      return [
        ...others.map((row) => overview(row, readLimit / others.length)),
        "Call read_sessions with a session's number to read all of its messages.",
      ].join("\n\n");
    },
  };
}

export type Projects = ReturnType<typeof createProjects>;
