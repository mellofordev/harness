import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { basename, dirname } from "node:path";
import type { Entry } from "@harness/contracts";
import { format, readLimit } from "./board.ts";
import { readGit } from "./git.ts";
import type { Store, Summary } from "./store.ts";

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

// Messages from threads in a project, oldest first, in pages.
export function pageProject(store: Store, projectId: number, after: number, include: (threadId: number) => boolean, tool: string) {
  const entries = store.projectEntries(projectId, after).filter((entry) => include(entry.threadId) && shared(entry));
  let size = 0;
  const end = entries.findIndex((entry, index) => (size += entry.text.length) > readLimit && index > 0);
  const page = end === -1 ? entries : entries.slice(0, end);
  return [
    ...page.map((entry) => `[thread ${entry.threadId}] ${format(entry)}`),
    end !== -1 && `More messages follow. Call ${tool} with after ${page.at(-1)!.id}.`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

function summaryText(store: Store, projectId: number, lane: string | null) {
  const summary = store.summary(projectId, lane);
  if (!summary) return null;
  const root = store.project(projectId)!.root;
  const scope = lane === null ? "the whole project" : laneName(root, lane);
  return { summary, text: `Summary of ${scope}, covering messages up to #${summary.through}:\n${summary.text}` };
}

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
    return pageProject(store, projectId!, after, (id) => titles.has(id), "read_project") || "No later messages.";
  }

  const project = summaryText(store, projectId!, null);
  let budget = readLimit - (project?.text.length ?? 0);
  const sections = others.map((thread) => {
    const status = thread.state.running ? "agents are working" : "nobody is working";
    const header = `Thread ${thread.id} "${thread.title}" in ${where(thread.lane)}. Updated ${thread.updatedAt}, ${status}.`;
    const { checkpoint } = thread.state;
    const covered = Math.max(checkpoint?.through ?? 0, project?.summary.through ?? 0);
    const entries = store.entries(thread.id, covered).filter(shared);
    const summary = checkpoint && covered === checkpoint.through && entries.find((entry) => entry.id === checkpoint.entryId);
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
  return [project?.text, "Other threads in this project, most recently active first:", ...sections, hint]
    .filter(Boolean)
    .join("\n\n");
}

// Everything a session needs to start work in a project: summaries, worktrees, open tasks and who is working.
export async function brief(store: Store, threadId: number) {
  const self = store.thread(threadId)!;
  if (self.projectId === null) return "This folder isn't part of a project.";
  const project = store.project(self.projectId)!;
  const git = await readGit(project.root);
  const threads = store.threads().filter((thread) => thread.projectId === project.id);
  const where = (lane: string | null) => laneName(project.root, lane ?? project.root);
  const lanes = git?.lanes.map((lane) => {
    const state = lane.base ? "base branch" : `${lane.ahead} ahead, ${lane.behind} behind ${git.base ?? "the base"}`;
    const mine = lane.path === self.lane ? " (yours)" : "";
    return `- ${lane.branch ?? "detached"} in ${lane.path ? where(lane.path) : "no worktree"}${mine}: ${state}, ${lane.changed.length} uncommitted files`;
  });
  const overlaps = git?.overlaps.map(({ file, lanes }) => `- ${file} is changed in ${lanes.map((index) => git.lanes[index]?.branch ?? "detached").join(" and ")}`);
  const tasks = threads.flatMap((thread) =>
    thread.state.tasks
      .filter((task) => !task.done)
      .map((task) => `- Thread ${thread.id} in ${where(thread.lane)}: task ${task.id} (${task.owner}) ${task.title}${task.files.length ? ` [${task.files.join(", ")}]` : ""}`),
  );
  const working = store
    .sessions(project.id, 50)
    .filter((session) => session.endedAt === null && session.threadId !== threadId)
    .map((session) => `- ${session.agent} in ${where(session.lane)}${session.threadId ? `, thread ${session.threadId}` : ""}`);
  return [
    `Project ${project.name} at ${project.root}. You are in ${where(self.lane)}, thread ${threadId}.`,
    summaryText(store, project.id, null)?.text,
    self.lane && summaryText(store, project.id, self.lane)?.text,
    lanes?.length && ["Worktrees:", ...lanes].join("\n"),
    overlaps?.length && ["Files changed in more than one worktree:", ...overlaps].join("\n"),
    tasks.length && ["Open tasks:", ...tasks].join("\n"),
    working.length && ["Working now:", ...working].join("\n"),
    readProject(store, threadId),
  ]
    .filter(Boolean)
    .join("\n\n");
}

// What a new project or worktree summary should cover, or null while there isn't enough new.
export function summaryDue(store: Store, projectId: number, lane: string | null, threshold: number) {
  const previous = store.summary(projectId, lane);
  const inScope = new Set(
    store
      .threads()
      .filter((thread) => thread.projectId === projectId && (lane === null || thread.lane === lane))
      .map((thread) => thread.id),
  );
  const entries = store
    .projectEntries(projectId, previous?.through ?? 0)
    .filter((entry) => inScope.has(entry.threadId) && (entry.kind === "board" || entry.kind === "chat"));
  const size = entries.reduce((total, entry) => total + entry.text.length, 0);
  return size > threshold ? { previous, through: entries.at(-1)!.id, inScope } : null;
}

export function summaryPrompt(store: Store, projectId: number, lane: string | null, due: { previous: Summary | null; through: number; inScope: Set<number> }) {
  const project = store.project(projectId)!;
  const scope = lane === null ? `the project ${project.name}` : `${laneName(project.root, lane)} of ${project.name}`;
  const entries = store
    .projectEntries(projectId, due.previous?.through ?? 0)
    .filter((entry) => due.inScope.has(entry.threadId) && entry.id <= due.through && (entry.kind === "board" || entry.kind === "chat"));
  let size = 0;
  const shown = entries.toReversed().filter((entry) => (size += entry.text.length) <= readLimit * 2).toReversed();
  return [
    `Several threads work on ${scope}, often in different git worktrees. Write a summary that stands in for their messages up to #${due.through}, for agents and people who start new sessions here.`,
    "Keep what was decided and why, what each thread is working on, findings, files and areas each thread owns, conflicts between threads and open questions. Cite messages as [thread 3] #12. Use plain text without Markdown, under 4000 characters. Call read_project to look up anything not shown here.",
    due.previous && `Build on the previous summary:\n${due.previous.text}`,
    entries.length > shown.length && `${entries.length - shown.length} earlier messages aren't shown.`,
    `Messages to cover:\n\n${shown.map((entry) => `[thread ${entry.threadId}] ${format(entry)}`).join("\n\n")}`,
    "Reply with only the summary.",
  ]
    .filter(Boolean)
    .join("\n\n");
}
