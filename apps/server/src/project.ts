import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { basename, dirname } from "node:path";
import type { Entry } from "@harness/contracts";
import { format, readLimit } from "./board.ts";
import type { Store } from "./store.ts";

function real(path: string) {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

// A project is a git repository and is shared by all of its worktrees. Each worktree is a lane.
// A folder outside git is a project with one lane.
export function locate(folder: string) {
  const result = spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir", "--show-toplevel"], {
    cwd: folder,
    encoding: "utf8",
  });
  const [common, top] = result.status === 0 ? result.stdout.trim().split("\n") : [];
  if (!common || !top) return { root: real(folder), lane: real(folder) };
  return { root: real(basename(common) === ".git" ? dirname(common) : common), lane: real(top) };
}

export function laneName(root: string, lane: string) {
  return lane === root ? "the main worktree" : `worktree ${basename(lane)}`;
}

const shared = (entry: Entry) => entry.kind === "board" || entry.kind === "chat" || entry.kind === "checkpoint";

// What other threads in the same project have said, for an agent in thread `threadId`.
export function readProject(store: Store, threadId: number, after?: number) {
  const self = store.thread(threadId)!;
  const projectId = self.projectId;
  const others = projectId === null ? [] : store.threads().filter((thread) => thread.projectId === projectId && thread.id !== threadId);
  if (!others.length) return "No other threads work on this project.";
  const root = store.project(projectId!)!.root;
  const where = (lane: string | null) => {
    const name = laneName(root, lane ?? root);
    return lane === self.lane ? `${name}, the same as yours` : name;
  };
  const titles = new Map(others.map((thread) => [thread.id, thread.title]));

  if (after !== undefined) {
    const entries = store.projectEntries(projectId!, after).filter((entry) => titles.has(entry.threadId) && shared(entry));
    let size = 0;
    const end = entries.findIndex((entry, index) => (size += entry.text.length) > readLimit && index > 0);
    const page = end === -1 ? entries : entries.slice(0, end);
    return [
      ...page.map((entry) => `[thread ${entry.threadId}] ${format(entry)}`),
      end !== -1 && `More messages follow. Call read_project with after ${page.at(-1)!.id}.`,
    ]
      .filter(Boolean)
      .join("\n\n") || "No later messages.";
  }

  let budget = readLimit;
  const sections = others.map((thread) => {
    const status = thread.state.running ? "agents are working" : "nobody is working";
    const header = `Thread ${thread.id} "${thread.title}" in ${where(thread.lane)}. Updated ${thread.updatedAt}, ${status}.`;
    const { checkpoint } = thread.state;
    const entries = store.entries(thread.id, checkpoint?.through ?? 0).filter(shared);
    const summary = checkpoint && entries.find((entry) => entry.id === checkpoint.entryId);
    const lines: string[] = [];
    if (summary && budget > 0) {
      budget -= summary.text.length;
      lines.push(`Checkpoint of messages up to #${checkpoint.through}:\n${summary.text}`);
    }
    const recent: string[] = [];
    for (const entry of entries.filter((entry) => entry.kind !== "checkpoint").toReversed()) {
      if ((budget -= entry.text.length) < 0) break;
      recent.unshift(format(entry));
    }
    return [header, ...lines, ...recent].join("\n\n");
  });
  const hint = budget < 0 ? "Some older messages aren't shown. Call read_project with after 0 to page through them." : "";
  return ["Other threads in this project, most recently active first:", ...sections, hint].filter(Boolean).join("\n\n");
}
