import { tmpdir } from "node:os";
import { agentNames, contract, type AgentName, type AgentOptions, type Thread } from "@harness/contracts";
import { defineTool, discover, SetupError } from "@harness/providers";
import { implement, ORPCError } from "@orpc/server";
import { z } from "zod";
import { format } from "./board.ts";
import { createFolder, createProject, listFolder, usableFolder } from "./folders.ts";
import { createChanges } from "./changes.ts";
import { readGit } from "./git.ts";
import { brief, laneName, locate, pageProject, readProject, summaryDue, summaryPrompt } from "./project.ts";
import type { NewEntry, Store } from "./store.ts";
import { shorten, writeSummary } from "./summaries.ts";
import { Team, type Outside, type Providers } from "./team.ts";

function titleFrom(text: string) {
  const line = text.split("\n")[0]!;
  return line.length > 80 ? `${line.slice(0, 80).replace(/\s+\S*$/, "")}…` : line;
}

const projectEntryLimit = 300;
const projectTextLimit = 4000;
const gitPoll = 3_000;

// Roughly 12,000 and 8,000 tokens of new messages before a project or worktree summary is written.
const projectSummaryThreshold = 48_000;
const laneSummaryThreshold = 32_000;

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

  function known(id: number) {
    const thread = store.thread(id);
    if (!thread) throw new ORPCError("NOT_FOUND", { message: "Thread not found." });
    return thread;
  }

  function team(id: number) {
    const thread = known(id);
    if (thread.state.external) throw new ORPCError("BAD_REQUEST", { message: "That thread is a session in another tool." });
    let found = teams.get(id);
    if (!found) {
      found = new Team(id, usableFolder(thread.folder), store, providers, changes.notify, outside);
      teams.set(id, found);
    }
    return found;
  }

  function external(id: number) {
    const thread = known(id);
    if (!thread.state.external) throw new ORPCError("BAD_REQUEST", { message: "That thread didn't join over MCP." });
    return { ...thread, external: thread.state.external };
  }

  // Sessions in other tools have no team, so their entries are saved directly.
  function addExternal(id: number, entry: NewEntry, cursor?: number) {
    store.commit(id, (add) => {
      add(entry);
      const state = store.thread(id)!.state;
      if (cursor !== undefined && state.external) state.external.cursor = cursor;
      return [state, undefined];
    });
    changes.notify();
  }

  const outside: Outside = {
    message(from, author, to, text) {
      const source = store.thread(from);
      const target = store.thread(to);
      if (!source || !target || to === from || target.projectId === null || target.projectId !== source.projectId) {
        return `There is no other thread ${to} in this project. Find thread numbers with read_project.`;
      }
      if (target.state.external) addExternal(to, { kind: "board", author, text, fromThread: from, sessionId: mcpSessions.get(from) ?? null });
      else team(to).receive(from, author, text);
      return `Sent to thread ${to} "${target.title}".`;
    },
    idle(threadId) {
      const projectId = store.thread(threadId)?.projectId;
      if (projectId != null) queueSummaries(projectId);
    },
  };

  const stopSummaries = new AbortController();
  const summarizing = new Set<number>();
  const attempted = new Map<string, number>();
  function queueSummaries(projectId: number) {
    if (closed || summarizing.has(projectId)) return;
    summarizing.add(projectId);
    void summarize(projectId).finally(() => summarizing.delete(projectId));
  }

  async function summarize(projectId: number) {
    const project = store.project(projectId)!;
    const threads = store.threads().filter((thread) => thread.projectId === projectId && !thread.state.external);
    if (threads.length < 2) return;
    const lanes = [...new Set(threads.map((thread) => thread.lane).filter((lane) => lane !== null))];
    for (const lane of [null, ...(lanes.length > 1 ? lanes : [])]) {
      const due = summaryDue(store, projectId, lane, lane === null ? projectSummaryThreshold : laneSummaryThreshold);
      const key = `${projectId}:${lane}`;
      if (!due || attempted.get(key) === due.through) continue;
      attempted.set(key, due.through);
      const writer = threads.find((thread) => lane === null || thread.lane === lane);
      if (!writer || closed) continue;
      const name = writer.state.lead ?? agentNames[0];
      const choice = writer.state.choices[name];
      const read = defineTool({
        name: "read_project",
        description: "Read messages from the project's threads, oldest first.",
        input: z.object({ after: z.int().nonnegative().optional() }),
        run: async ({ after }) => pageProject(store, projectId, after ?? 0, (id) => due.inScope.has(id), "read_project") || "No later messages.",
      });
      const text = await writeSummary({
        provider: providers[name],
        cwd: project.root,
        prompt: summaryPrompt(store, projectId, lane, due),
        tools: [read],
        choice,
        signal: stopSummaries.signal,
        onUsage: (models) => {
          for (const { model, tokens } of models) store.addUsage(writer.id, name, "checkpoint", model ?? choice?.model ?? null, tokens);
        },
      });
      if (text && !closed) {
        store.addSummary(projectId, lane, due.through, name, shorten(text));
        changes.notify();
      }
    }
  }

  const mcpSessions = new Map<number, number>();

  function view(thread: ReturnType<Store["threads"]>[number]): Thread {
    const { id, title, folder, projectId, lane, updatedAt, state } = thread;
    const agents = teams.get(id)?.status() ?? agentNames.map((name) => ({ name, state: "idle" as const }));
    return {
      id,
      title,
      lead: state.lead,
      folder,
      projectId,
      lane,
      updatedAt,
      agents: state.external ? [] : agents,
      tasks: state.tasks,
      choices: state.choices,
      settings: state.settings,
      external: state.external?.agent ?? null,
    };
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
    send: rpc.send.handler(({ input }) => {
      if (!known(input.threadId).state.external) return team(input.threadId).userMessage(input.text);
      addExternal(input.threadId, { kind: "chat", author: "You", text: input.text });
      return store.entries(input.threadId).at(-1)!;
    }),
    rerun: rpc.rerun.handler(({ input }) => {
      const found = team(input.threadId);
      if (found.running) throw new ORPCError("CONFLICT", { message: "The agents are still working." });
      if (!found.rerun()) throw new ORPCError("BAD_REQUEST", { message: "There's no message to run again." });
    }),
    configure: rpc.configure.handler(({ input: { threadId, ...changes } }) => {
      const found = team(threadId);
      if (changes.lead && changes.lead !== found.board.state.lead && found.running) {
        throw new ORPCError("CONFLICT", { message: "Stop the agents before you change the lead." });
      }
      found.configure(changes);
      found.settle();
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
    projectUsage: rpc.projectUsage.handler(({ input }) => store.projectUsage(knownProject(input.projectId))),
    join: rpc.join.handler(({ input }) => {
      const folder = usableFolder(input.folder);
      const where = place(folder);
      const reused = store
        .threads()
        .find((thread) => thread.state.external?.agent === input.agent && thread.lane === where.lane && thread.projectId === where.projectId);
      const root = store.project(where.projectId)!.root;
      const thread =
        reused ??
        store.createThread(`${input.agent} in ${laneName(root, where.lane)}`, folder, { external: { agent: input.agent, cursor: 0 } }, where);
      const previous = mcpSessions.get(thread.id);
      if (previous !== undefined) store.endSession(previous);
      mcpSessions.set(thread.id, store.startSession({ ...where, agent: input.agent, source: "mcp", threadId: thread.id }));
      if (!reused) addExternal(thread.id, { kind: "notice", author: input.agent, text: "joined the board", sessionId: mcpSessions.get(thread.id) });
      changes.notify();
      return { threadId: thread.id, ...where };
    }),
    leave: rpc.leave.handler(({ input }) => {
      external(input.threadId);
      const session = mcpSessions.get(input.threadId);
      if (session !== undefined) store.endSession(session);
      mcpSessions.delete(input.threadId);
      changes.notify();
    }),
    brief: rpc.brief.handler(({ input }) => brief(store, external(input.threadId).id)),
    post: rpc.post.handler(({ input }) => {
      const thread = external(input.threadId);
      addExternal(thread.id, { kind: "board", author: thread.external.agent, text: input.text, sessionId: mcpSessions.get(thread.id) ?? null });
      return "Posted to the project board.";
    }),
    ask: rpc.ask.handler(({ input }) => {
      const thread = external(input.threadId);
      return outside.message(thread.id, thread.external.agent, input.to, input.text);
    }),
    inbox: rpc.inbox.handler(({ input }) => {
      const thread = external(input.threadId);
      const unread = store
        .entries(thread.id, thread.external.cursor)
        .filter((entry) => entry.author !== thread.external.agent && entry.kind !== "notice");
      if (!unread.length) return "No new messages.";
      store.commit(thread.id, () => {
        const state = store.thread(thread.id)!.state;
        state.external!.cursor = unread.at(-1)!.id;
        return [state, undefined];
      });
      return unread.map(format).join("\n\n");
    }),
    read: rpc.read.handler(({ input }) => {
      const thread = external(input.threadId);
      if (input.after === undefined) return readProject(store, thread.id);
      return pageProject(store, thread.projectId!, input.after, (id) => id !== thread.id, "read") || "No later messages.";
    }),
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
      stopSummaries.abort();
      changes.notify();
      for (const team of teams.values()) team.close();
    },
  };
}
