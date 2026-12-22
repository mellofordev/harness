import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { basename } from "node:path";
import {
  agentNames,
  defaultSettings,
  type AgentName,
  type Choices,
  type Entry,
  type Project,
  type ProjectUsageRow,
  type Session,
  type Settings,
  type Task,
  type UsageRow,
} from "@harness/contracts";
import type { Tokens } from "@harness/providers";

export type ThreadState = {
  lead: AgentName | null;
  choices: Choices;
  running: boolean;
  paused: boolean;
  owesReply: boolean;
  tasks: Task[];
  questions: { from: AgentName; to: AgentName }[];
  agents: Record<AgentName, { cursor: number; wake: boolean; turns: number }>;
  checkpoint: { entryId: number; through: number } | null;
  compactedThrough: number;
  settings: Settings;
  // The agent name of a session in another tool, and how far it has read its inbox.
  external: { agent: string; cursor: number } | null;
};
type ThreadRow = {
  id: number;
  title: string;
  folder: string;
  projectId: number | null;
  lane: string | null;
  updatedAt: string;
  state: ThreadState;
};
export type Place = { projectId: number; lane: string };
export type NewEntry = Pick<Entry, "kind" | "author" | "text"> &
  Partial<Pick<Entry, "to" | "task" | "sessionId" | "fromThread">>;
// A summary of a whole project (lane null) or of one worktree, written as their boards grow.
export type Summary = { id: number; projectId: number; lane: string | null; through: number; author: string; text: string; createdAt: string };
type EntryRow = Omit<Entry, "task"> & { taskId: number | null; taskDone: number };

function parseState(json: string): ThreadState {
  const saved = JSON.parse(json) as Partial<ThreadState>;
  return {
    lead: null,
    choices: {},
    running: false,
    paused: false,
    owesReply: false,
    tasks: [],
    questions: [],
    checkpoint: null,
    compactedThrough: 0,
    external: null,
    ...saved,
    settings: { ...defaultSettings, ...saved.settings },
    agents: Object.fromEntries(
      agentNames.map((name) => [name, saved.agents?.[name] ?? { cursor: 0, wake: false, turns: 0 }]),
    ) as ThreadState["agents"],
  };
}

export function openStore(path: string) {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS threads (
      id INTEGER PRIMARY KEY,
      title TEXT NOT NULL,
      folder TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT '{}',
      updatedAt TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS entries (
      id INTEGER PRIMARY KEY,
      threadId INTEGER NOT NULL REFERENCES threads(id),
      kind TEXT NOT NULL,
      author TEXT NOT NULL,
      text TEXT NOT NULL,
      "to" TEXT,
      taskId INTEGER,
      taskDone INTEGER NOT NULL DEFAULT 0,
      createdAt TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS entries_by_thread ON entries(threadId, id);
    CREATE TABLE IF NOT EXISTS usage (
      id INTEGER PRIMARY KEY,
      threadId INTEGER NOT NULL REFERENCES threads(id),
      agent TEXT NOT NULL,
      model TEXT,
      purpose TEXT NOT NULL,
      input INTEGER NOT NULL,
      output INTEGER NOT NULL,
      cacheRead INTEGER NOT NULL,
      cacheWrite INTEGER NOT NULL,
      reasoning INTEGER NOT NULL,
      createdAt TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS usage_by_thread ON usage(threadId);
    CREATE TABLE IF NOT EXISTS projects (
      id INTEGER PRIMARY KEY,
      root TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      id INTEGER PRIMARY KEY,
      projectId INTEGER NOT NULL REFERENCES projects(id),
      lane TEXT NOT NULL,
      agent TEXT NOT NULL,
      source TEXT NOT NULL,
      threadId INTEGER REFERENCES threads(id),
      startedAt TEXT NOT NULL,
      endedAt TEXT
    );
    CREATE INDEX IF NOT EXISTS sessions_by_project ON sessions(projectId, id);
    CREATE TABLE IF NOT EXISTS summaries (
      id INTEGER PRIMARY KEY,
      projectId INTEGER NOT NULL REFERENCES projects(id),
      lane TEXT,
      through INTEGER NOT NULL,
      author TEXT NOT NULL,
      text TEXT NOT NULL,
      createdAt TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS summaries_by_project ON summaries(projectId, lane, id);
  `);
  const added = {
    threads: { state: "TEXT NOT NULL DEFAULT '{}'", projectId: "INTEGER", lane: "TEXT" },
    entries: {
      to: "TEXT",
      taskId: "INTEGER",
      taskDone: "INTEGER NOT NULL DEFAULT 0",
      sessionId: "INTEGER",
      fromThread: "INTEGER",
    },
  };
  for (const [table, columns] of Object.entries(added)) {
    const known = db.prepare("SELECT name FROM pragma_table_info(?)").all(table).map(({ name }) => name);
    for (const [name, type] of Object.entries(columns)) {
      if (!known.includes(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN "${name}" ${type}`);
    }
  }

  db.exec("CREATE INDEX IF NOT EXISTS threads_by_project ON threads(projectId)");
  const insertThread = db.prepare(
    "INSERT INTO threads (title, folder, projectId, lane, state, updatedAt) VALUES (?, ?, ?, ?, ?, ?) RETURNING *",
  );
  const placeThread = db.prepare("UPDATE threads SET projectId = ?, lane = ? WHERE id = ?");
  const allThreads = db.prepare("SELECT * FROM threads ORDER BY updatedAt DESC, id DESC");
  const oneThread = db.prepare("SELECT * FROM threads WHERE id = ?");
  const saveState = db.prepare("UPDATE threads SET state = ? WHERE id = ?");
  const touch = db.prepare("UPDATE threads SET updatedAt = ? WHERE id = ?");
  const insertEntry = db.prepare(
    `INSERT INTO entries (threadId, kind, author, text, "to", taskId, taskDone, sessionId, fromThread, createdAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
  );
  const projectEntriesAfter = db.prepare(
    `SELECT entries.* FROM entries JOIN threads ON threads.id = entries.threadId
     WHERE threads.projectId = ? AND entries.id > ? AND entries.kind != 'step' ORDER BY entries.id`,
  );
  const latestProjectEntries = db.prepare(
    `SELECT * FROM (SELECT entries.* FROM entries JOIN threads ON threads.id = entries.threadId
     WHERE threads.projectId = ? AND entries.kind != 'step' ORDER BY entries.id DESC LIMIT ?) ORDER BY id`,
  );
  const upsertProject = db.prepare(
    "INSERT INTO projects (root, name) VALUES (?, ?) ON CONFLICT(root) DO UPDATE SET root = root RETURNING *",
  );
  const allProjects = db.prepare("SELECT * FROM projects ORDER BY id");
  const oneProject = db.prepare("SELECT * FROM projects WHERE id = ?");
  const insertSession = db.prepare(
    `INSERT INTO sessions (projectId, lane, agent, source, threadId, startedAt) VALUES (?, ?, ?, ?, ?, ?) RETURNING id`,
  );
  const finishSession = db.prepare("UPDATE sessions SET endedAt = ? WHERE id = ? AND endedAt IS NULL");
  const finishOpenSessions = db.prepare("UPDATE sessions SET endedAt = ? WHERE source = ? AND endedAt IS NULL");
  const projectSessions = db.prepare("SELECT * FROM sessions WHERE projectId = ? ORDER BY id DESC LIMIT ?");
  const entriesAfter = db.prepare("SELECT * FROM entries WHERE threadId = ? AND id > ? ORDER BY id");
  const insertUsage = db.prepare(
    `INSERT INTO usage (threadId, agent, model, purpose, input, output, cacheRead, cacheWrite, reasoning, createdAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const projectUsageTotals = db.prepare(
    `SELECT usage.threadId, agent, model, purpose, COUNT(*) AS requests, SUM(input) AS input, SUM(output) AS output,
       SUM(cacheRead) AS cacheRead, SUM(cacheWrite) AS cacheWrite, SUM(reasoning) AS reasoning
     FROM usage JOIN threads ON threads.id = usage.threadId WHERE threads.projectId = ?
     GROUP BY usage.threadId, agent, model, purpose ORDER BY usage.threadId, MIN(usage.id)`,
  );
  const insertSummary = db.prepare(
    "INSERT INTO summaries (projectId, lane, through, author, text, createdAt) VALUES (?, ?, ?, ?, ?, ?) RETURNING *",
  );
  const latestSummary = db.prepare(
    "SELECT * FROM summaries WHERE projectId = ? AND lane IS ? ORDER BY id DESC LIMIT 1",
  );
  const usageTotals = db.prepare(
    `SELECT agent, model, purpose, COUNT(*) AS requests, SUM(input) AS input, SUM(output) AS output,
       SUM(cacheRead) AS cacheRead, SUM(cacheWrite) AS cacheWrite, SUM(reasoning) AS reasoning
     FROM usage WHERE threadId = ? GROUP BY agent, model, purpose ORDER BY MIN(id)`,
  );

  const read = (row: unknown) => {
    const { id, title, folder, projectId, lane, updatedAt, state } = row as Omit<ThreadRow, "state"> & { state: string };
    return { id, title, folder, projectId, lane, updatedAt, state: parseState(state) };
  };

  const readEntry = (row: unknown): Entry => {
    const { taskId, taskDone, ...entry } = row as EntryRow;
    return { ...entry, task: taskId === null ? null : { id: taskId, done: Boolean(taskDone) } };
  };

  return {
    createThread: (title: string, folder: string, state: Partial<ThreadState> = {}, place: Place | null = null) =>
      read(
        insertThread.get(
          title,
          folder,
          place?.projectId ?? null,
          place?.lane ?? null,
          JSON.stringify(state),
          new Date().toISOString(),
        ),
      ),
    placeThread: (id: number, { projectId, lane }: Place) => void placeThread.run(projectId, lane, id),
    project: (root: string | number): Project | undefined =>
      (typeof root === "number"
        ? oneProject.get(root)
        : upsertProject.get(root, basename(root) || root)) as Project | undefined,
    projects: () => allProjects.all().map((row) => ({ ...row }) as Project),
    projectEntries: (projectId: number, after = 0) => projectEntriesAfter.all(projectId, after).map(readEntry),
    latestProjectEntries: (projectId: number, limit: number) =>
      latestProjectEntries.all(projectId, limit).map(readEntry),
    startSession(session: Omit<Session, "id" | "startedAt" | "endedAt">) {
      const { projectId, lane, agent, source, threadId } = session;
      const now = new Date().toISOString();
      return (insertSession.get(projectId, lane, agent, source, threadId, now) as { id: number }).id;
    },
    endSession: (id: number) => void finishSession.run(new Date().toISOString(), id),
    endOpenSessions: (source: Session["source"]) => void finishOpenSessions.run(new Date().toISOString(), source),
    sessions: (projectId: number, limit = 200) => projectSessions.all(projectId, limit).map((row) => ({ ...row }) as Session),
    threads: (): ThreadRow[] => allThreads.all().map(read),
    thread(id: number): ThreadRow | undefined {
      const row = oneThread.get(id);
      return row && read(row);
    },
    entries: (threadId: number, after = 0) => entriesAfter.all(threadId, after).map(readEntry),
    addUsage(threadId: number, agent: AgentName, purpose: UsageRow["purpose"], model: string | null, tokens: Tokens) {
      const { input, output, cacheRead, cacheWrite, reasoning } = tokens;
      const now = new Date().toISOString();
      insertUsage.run(threadId, agent, model, purpose, input, output, cacheRead, cacheWrite, reasoning, now);
    },
    usage: (threadId: number) => usageTotals.all(threadId).map((row) => ({ ...row }) as UsageRow),
    projectUsage: (projectId: number) =>
      projectUsageTotals.all(projectId).map((row) => ({ ...row }) as ProjectUsageRow),
    addSummary(projectId: number, lane: string | null, through: number, author: string, text: string) {
      return { ...insertSummary.get(projectId, lane, through, author, text, new Date().toISOString()) } as Summary;
    },
    summary(projectId: number, lane: string | null) {
      const row = latestSummary.get(projectId, lane);
      return row ? ({ ...row } as Summary) : null;
    },
    // Saves the new state together with the entries that explain it, or neither.
    commit<Result>(threadId: number, change: (add: (entry: NewEntry) => Entry) => [ThreadState, Result]) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const [state, result] = change(({ kind, author, text, to = null, task = null, sessionId = null, fromThread = null }) => {
          const now = new Date().toISOString();
          if (kind !== "step" && kind !== "checkpoint") touch.run(now, threadId);
          const done = Number(task?.done ?? false);
          return readEntry(
            insertEntry.get(threadId, kind, author, text, to, task?.id ?? null, done, sessionId, fromThread, now),
          );
        });
        saveState.run(JSON.stringify(state), threadId);
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    close: () => db.close(),
  };
}

export type Store = ReturnType<typeof openStore>;
