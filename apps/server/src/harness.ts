import { tmpdir } from "node:os";
import { agentNames, contract, type AgentName, type AgentOptions, type Thread } from "@harness/contracts";
import { discover, SetupError } from "@harness/providers";
import { implement, ORPCError } from "@orpc/server";
import { createFolder, createProject, listFolder, usableFolder } from "./folders.ts";
import { createChanges } from "./changes.ts";
import { readGit } from "./git.ts";
import { locate } from "./project.ts";
import type { Store } from "./store.ts";
import { Team, type Providers } from "./team.ts";

function titleFrom(text: string) {
  const line = text.split("\n")[0]!;
  return line.length > 80 ? `${line.slice(0, 80).replace(/\s+\S*$/, "")}…` : line;
}

const projectEntryLimit = 300;
const projectTextLimit = 4000;
const gitPoll = 3_000;

const optionsLifetime = 10 * 60_000;
const optionsLimit = 20_000;
export const heartbeat = 10_000;

export function createHarness(store: Store, providers: Providers, projects: string) {
  const teams = new Map<number, Team>();
  const changes = createChanges();
  let closed = false;
  const place = (folder: string) => {
    const { root, lane } = locate(folder);
    return { projectId: store.project(root)!.id, lane };
  };
  store.endOpenSessions("harness");
  for (const { id, folder, projectId } of store.threads()) {
    if (projectId === null) store.placeThread(id, place(folder));
  }
  for (const { id, state } of store.threads()) {
    if (!state.running) continue;
    store.commit(id, (add) => {
      add({
        kind: "notice",
        author: "Harness",
        text: "restarted while agents were working. Send a message to continue.",
      });
      return [{ ...state, running: false, paused: true }, undefined];
    });
  }

  function team(id: number) {
    const thread = store.thread(id);
    if (!thread) throw new ORPCError("NOT_FOUND", { message: "Thread not found." });
    let found = teams.get(id);
    if (!found) {
      found = new Team(id, usableFolder(thread.folder), store, providers, changes.notify);
      teams.set(id, found);
    }
    return found;
  }

  function view(thread: ReturnType<Store["threads"]>[number]): Thread {
    const { id, title, folder, projectId, lane, updatedAt, state } = thread;
    const agents = teams.get(id)?.status() ?? agentNames.map((name) => ({ name, state: "idle" as const }));
    return { id, title, lead: state.lead, folder, projectId, lane, updatedAt, agents, tasks: state.tasks, choices: state.choices };
  }

  function knownProject(projectId: number) {
    if (!store.project(projectId)) throw new ORPCError("NOT_FOUND", { message: "Project not found." });
    return projectId;
  }

  const entries = (id: number, after: number) =>
    teams.get(id)?.board.entries(after) ?? store.entries(id, after);

  const options = new Map<AgentName, { read: Promise<AgentOptions>; expires: number }>();
  function agentOptions(name: AgentName) {
    const known = options.get(name);
    if (known && known.expires > Date.now()) return known.read;
    const read = providers[name].options({ cwd: tmpdir(), signal: AbortSignal.timeout(optionsLimit) });
    options.set(name, { read, expires: Date.now() + optionsLifetime });
    return read.catch((cause) => {
      options.delete(name);
      if (cause instanceof SetupError) throw new ORPCError("PRECONDITION_FAILED", { message: cause.message });
      throw cause;
    });
  }

  const rpc = implement(contract);
  const router = rpc.router({
    threads: rpc.threads.handler(() => store.threads().map(view)),
    create: rpc.create.handler(({ input }) => {
      const title = titleFrom(input.text);
      const folder = input.folder ? usableFolder(input.folder) : createProject(projects, title);
      const { id } = store.createThread(title, folder, { lead: input.lead, choices: input.choices }, place(folder));
      team(id).userMessage(input.text);
      return view(store.thread(id)!);
    }),
    send: rpc.send.handler(({ input }) => team(input.threadId).userMessage(input.text)),
    configure: rpc.configure.handler(({ input: { threadId, ...changes } }) => {
      const found = team(threadId);
      if (changes.lead && changes.lead !== found.board.state.lead && found.running) {
        throw new ORPCError("CONFLICT", { message: "Stop the agents before you change the lead." });
      }
      found.configure(changes);
    }),
    options: rpc.options.handler(({ input }) => agentOptions(input.agent)),
    stop: rpc.stop.handler(({ input }) => team(input.threadId).stop()),
    entries: rpc.entries.handler(({ input }) => entries(input.threadId, input.after)),
    watch: rpc.watch.handler(async function* ({ input, signal }) {
      let { after } = input;
      let sent = "";
      while (!closed && !signal?.aborted) {
        const change = changes.next(heartbeat, signal);
        const threads = store.threads().map(view);
        const added = input.threadId === null ? [] : [...entries(input.threadId, after)];
        after = added.at(-1)?.id ?? after;
        const current = JSON.stringify(threads);
        yield { threads: current === sent ? null : threads, entries: added };
        sent = current;
        await change;
      }
    }),
    handoff: rpc.handoff.handler(({ input }) => {
      const source = team(input.threadId);
      const { title, folder } = store.thread(input.threadId)!;
      return [`Task: ${title}\nFolder: ${folder}`, source.board.handoff(source.openTasks())].join("\n\n");
    }),
    usage: rpc.usage.handler(({ input }) => {
      if (!store.thread(input.threadId)) throw new ORPCError("NOT_FOUND", { message: "Thread not found." });
      return store.usage(input.threadId);
    }),
    projects: rpc.projects.handler(() => store.projects()),
    harnesses: rpc.harnesses.handler(() => discover()),
    watchProject: rpc.watchProject.handler(async function* ({ input, signal }) {
      const project = store.project(knownProject(input.projectId))!;
      let sent = "";
      let quiet = 0;
      while (!closed && !signal?.aborted) {
        const change = changes.next(gitPoll, signal);
        const entries = store
          .latestProjectEntries(project.id, projectEntryLimit)
          .map((entry) => ({ ...entry, text: entry.text.length > projectTextLimit ? `${entry.text.slice(0, projectTextLimit)}…` : entry.text }));
        const view = { project, git: await readGit(project.root), sessions: store.sessions(project.id, 50), entries };
        const current = JSON.stringify(view);
        quiet += gitPoll;
        if (current !== sent || quiet >= heartbeat) {
          yield current === sent ? null : view;
          sent = current;
          quiet = 0;
        }
        await change;
      }
    }),
    sessions: rpc.sessions.handler(({ input }) => store.sessions(knownProject(input.projectId))),
    projectEntries: rpc.projectEntries.handler(({ input }) =>
      store.projectEntries(knownProject(input.projectId), input.after),
    ),
    listFolder: rpc.listFolder.handler(({ input }) => listFolder(input.path)),
    createFolder: rpc.createFolder.handler(({ input }) => createFolder(input.parent, input.name)),
  });

  return {
    router,
    close() {
      closed = true;
      changes.notify();
      for (const team of teams.values()) team.close();
    },
  };
}
