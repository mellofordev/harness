import { agentNames, contract, type AgentName, type Overview } from "@harness/contracts";
import { implement, ORPCError } from "@orpc/server";
import { createFolder, createProject, listFolder, usableFolder } from "./folders.ts";
import { createChanges } from "./changes.ts";
import { createProjects, titleFrom } from "./project.ts";
import { Session, type Providers } from "./session.ts";
import type { Store } from "./store.ts";

export const heartbeat = 10_000;
const previewLimit = 1_200;
const preview = (text: string) => (text.length > previewLimit ? `${text.slice(0, previewLimit).trimEnd()}…` : text);

export function createHarness(
  store: Store,
  providers: Providers,
  newProjects: string,
  installed: () => AgentName[] = () => [...agentNames],
) {
  const live = new Map<number, Session>();
  const changes = createChanges();
  let closed = false;

  function knownProject(id: number) {
    const project = store.project(id);
    if (!project) throw new ORPCError("NOT_FOUND", { message: "Project not found." });
    return project;
  }

  function knownSession(id: number) {
    const session = store.session(id);
    if (!session) throw new ORPCError("NOT_FOUND", { message: "Session not found." });
    return session;
  }

  function find(id: number) {
    let session = live.get(id);
    if (!session) {
      const { folder } = knownProject(knownSession(id).projectId);
      session = new Session(id, usableFolder(folder), store, providers, changes.notify, projects);
      live.set(id, session);
    }
    return session;
  }

  const projects = createProjects(store, find, live, installed);
  pauseInterrupted();

  // Sessions that were working when the server went down, and those waiting for their answers.
  function pauseInterrupted() {
    const sessions = new Map(store.sessions().map((session) => [session.id, session]));
    const interrupted = new Set([...sessions.values()].filter(({ state }) => state.running).map(({ id }) => id));
    for (const id of interrupted) {
      const due = sessions.get(id)?.state.due;
      if (due && sessions.has(due.session)) interrupted.add(due.session);
    }
    for (const id of interrupted) {
      const { state } = sessions.get(id)!;
      store.commit(id, (add) => {
        add({ kind: "notice", author: "Harness", text: "restarted while agents were working. Send a message to continue." });
        return [{ ...state, running: false, paused: true }, undefined];
      });
    }
  }

  function overview(): Overview {
    const sessions = store.sessions().map((row) => {
      const { id, projectId, title, updatedAt, state } = row;
      const first = store.firstMessage(id);
      const names = Object.keys(state.agents) as AgentName[];
      return {
        id,
        projectId,
        title,
        text: preview(first?.text ?? title),
        author: state.author,
        openedFrom: state.openedFrom,
        createdAt: first?.createdAt ?? updatedAt,
        updatedAt,
        status: projects.status(row),
        agents: live.get(id)?.status ?? names.map((name) => ({ name, state: "idle" as const })),
        answer: state.answer && preview(state.answer),
        replies: Math.max(store.talkCount(id) - 1, 0),
      };
    });
    return {
      projects: store.projects().map(({ id, name, folder, createdAt }) => {
        const updates = sessions.filter(({ projectId }) => projectId === id).map(({ updatedAt }) => updatedAt);
        return { id, name, folder, updatedAt: updates.toSorted().at(-1) ?? createdAt };
      }),
      sessions,
    };
  }

  const viewSession = (id: number) => overview().sessions.find((session) => session.id === id)!;
  const messages = (id: number, after: number) => live.get(id)?.board.messages(after) ?? store.messages(id, after);

  const rpc = implement(contract);
  const router = rpc.router({
    overview: rpc.overview.handler(overview),
    start: rpc.start.handler(({ input: { text, folder } }) => {
      const { id } = store.projectIn(folder ? usableFolder(folder) : createProject(newProjects, titleFrom(text)));
      return viewSession(projects.start(id, text));
    }),
    reply: rpc.reply.handler(({ input: { sessionId, text } }) => projects.reply(sessionId, text)),
    stop: rpc.stop.handler(({ input }) => {
      if ("sessionId" in input) projects.stop(input.sessionId);
      else projects.stopAll(input.projectId);
    }),
    messages: rpc.messages.handler(({ input: { sessionId, after } }) => messages(knownSession(sessionId).id, after)),
    watch: rpc.watch.handler(async function* ({ input, signal }) {
      let { after } = input;
      let sent = "";
      while (!closed && !signal?.aborted) {
        const change = changes.next(heartbeat, signal);
        const current = overview();
        const added = input.sessionId === null ? [] : [...messages(input.sessionId, after)];
        after = added.at(-1)?.id ?? after;
        const text = JSON.stringify(current);
        yield { overview: text === sent ? null : current, messages: added };
        sent = text;
        await change;
      }
    }),
    usage: rpc.usage.handler(({ input }) => store.usage(knownProject(input.projectId).id)),
    listFolder: rpc.listFolder.handler(({ input }) => listFolder(input.path)),
    createFolder: rpc.createFolder.handler(({ input }) => createFolder(input.parent, input.name)),
  });

  return {
    router,
    close() {
      closed = true;
      changes.notify();
      for (const session of live.values()) session.close();
    },
  };
}
