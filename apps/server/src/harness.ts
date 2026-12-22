import { agentNames, contract, type Thread } from "@harness/contracts";
import { implement, ORPCError } from "@orpc/server";
import { createFolder, createProject, listFolder, usableFolder } from "./folders.ts";
import type { Store } from "./store.ts";
import { Team, type Providers } from "./team.ts";

function titleFrom(text: string) {
  const line = text.split("\n")[0]!;
  return line.length > 80 ? `${line.slice(0, 80).replace(/\s+\S*$/, "")}…` : line;
}

export function createHarness(store: Store, providers: Providers, projects: string) {
  const teams = new Map<number, Team>();
  for (const thread of store.threads()) {
    if (!thread.running) continue;
    store.setRunning(thread.id, false);
    store.add(thread.id, {
      kind: "notice",
      author: "Harness",
      text: "restarted while agents were working. Send a message to continue.",
    });
  }

  function team(id: number) {
    const thread = store.thread(id);
    if (!thread) throw new ORPCError("NOT_FOUND", { message: "Thread not found." });
    let found = teams.get(id);
    if (!found) {
      found = new Team(id, usableFolder(thread.folder), store, providers);
      teams.set(id, found);
    }
    return found;
  }

  function view({ id, title, lead, folder, updatedAt }: ReturnType<Store["threads"]>[number]): Thread {
    const agents = teams.get(id)?.status() ?? agentNames.map((name) => ({ name, state: "idle" as const }));
    return { id, title, lead, folder, updatedAt, agents };
  }

  const rpc = implement(contract);
  const router = rpc.router({
    threads: rpc.threads.handler(() => store.threads().map(view)),
    create: rpc.create.handler(({ input }) => {
      const title = titleFrom(input.text);
      const folder = input.folder ? usableFolder(input.folder) : createProject(projects, title);
      const { id } = store.createThread(title, folder);
      team(id).userMessage(input.text);
      return view(store.thread(id)!);
    }),
    send: rpc.send.handler(({ input }) => team(input.threadId).userMessage(input.text)),
    stop: rpc.stop.handler(({ input }) => team(input.threadId).stop()),
    entries: rpc.entries.handler(({ input }) => store.entries(input.threadId, input.after)),
    listFolder: rpc.listFolder.handler(({ input }) => listFolder(input.path)),
    createFolder: rpc.createFolder.handler(({ input }) => createFolder(input.parent, input.name)),
  });

  return {
    router,
    close() {
      for (const team of teams.values()) team.close();
    },
  };
}
