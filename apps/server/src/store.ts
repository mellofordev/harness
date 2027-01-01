import { mkdirSync } from "node:fs";
import { basename, dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { agentNames, type AgentName, type Message, type UsageRow } from "@harness/contracts";
import type { Tokens } from "@harness/providers";

export type AgentState = {
  cursor: number;
  wake: boolean;
  turns: number;
  // What the agent wrote down for itself when its context was compacted.
  notes?: { text: string; through: number };
};
export type SessionState = {
  agents: Partial<Record<AgentName, AgentState>>;
  running: boolean;
  paused: boolean;
  author: string;
  openedFrom: number | null;
  // The agent in another session that waits for this one's answer.
  due: { session: number; agent: string } | null;
  owesAnswer: boolean;
  answer: string | null;
  answeredBy: string | null;
  // Who was asked to answer when everyone had stopped.
  closer: string | null;
  checkpoint: { entryId: number; through: number } | null;
  compactedThrough: number;
};
export type ProjectRow = { id: number; name: string; folder: string; createdAt: string };
export type SessionRow = { id: number; projectId: number; title: string; updatedAt: string; state: SessionState };
export type NewMessage = Pick<Message, "kind" | "author" | "text"> & Partial<Pick<Message, "to" | "fromSession">>;

export const newcomer = (): AgentState => ({ cursor: 0, wake: false, turns: 0 });

function parseState(json: string): SessionState {
  const saved = JSON.parse(json) as Partial<SessionState>;
  const agents = agentNames.flatMap((name) => {
    const agent = saved.agents?.[name];
    return agent ? [[name, agent]] : [];
  });
  return {
    running: saved.running ?? false,
    paused: saved.paused ?? false,
    author: saved.author ?? "You",
    openedFrom: saved.openedFrom ?? null,
    due: saved.due || null,
    owesAnswer: saved.owesAnswer ?? false,
    answer: saved.answer ?? null,
    answeredBy: saved.answeredBy ?? null,
    closer: saved.closer ?? null,
    checkpoint: saved.checkpoint ?? null,
    compactedThrough: saved.compactedThrough ?? 0,
    agents: Object.fromEntries(agents),
  };
}

export function openStore(path: string) {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  // Tables keep the names they started with: projects are in channels, sessions in threads and their
  // messages in entries.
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
  `);
  const added = {
    threads: { state: "TEXT NOT NULL DEFAULT '{}'", channelId: "INTEGER" },
    entries: { to: "TEXT", fromThread: "INTEGER" },
  };
  for (const [table, columns] of Object.entries(added)) {
    const known = db.prepare("SELECT name FROM pragma_table_info(?)").all(table).map(({ name }) => name);
    for (const [name, type] of Object.entries(columns)) {
      if (!known.includes(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN "${name}" ${type}`);
    }
  }
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'channels'").get()) addProjects(db);

  const insertProject = db.prepare("INSERT INTO channels (name, folder, createdAt) VALUES (?, ?, ?) RETURNING *");
  const allProjects = db.prepare("SELECT * FROM channels ORDER BY id");
  const projectByFolder = db.prepare("SELECT * FROM channels WHERE folder = ? ORDER BY id LIMIT 1");
  const oneProject = db.prepare("SELECT * FROM channels WHERE id = ?");
  const insertSession = db.prepare(
    "INSERT INTO threads (title, folder, channelId, state, updatedAt) VALUES (?, ?, ?, ?, ?) RETURNING *",
  );
  const allSessions = db.prepare("SELECT * FROM threads ORDER BY id");
  const projectSessions = db.prepare("SELECT * FROM threads WHERE channelId = ? ORDER BY id");
  const oneSession = db.prepare("SELECT * FROM threads WHERE id = ?");
  const firstMessage = db.prepare("SELECT text, createdAt FROM entries WHERE threadId = ? AND kind = 'chat' ORDER BY id LIMIT 1");
  const talkCount = db.prepare("SELECT COUNT(*) AS count FROM entries WHERE threadId = ? AND kind IN ('chat', 'board')");
  const openedSinceRequest = db.prepare(
    `SELECT COUNT(*) AS count FROM threads
     WHERE channelId = ?1 AND (SELECT MIN(id) FROM entries WHERE threadId = threads.id) > (
       SELECT COALESCE(MAX(entries.id), 0) FROM entries JOIN threads ON threads.id = entries.threadId
       WHERE threads.channelId = ?1 AND kind = 'chat' AND author = 'You' AND fromThread IS NULL
     )`,
  );
  const saveState = db.prepare("UPDATE threads SET state = ? WHERE id = ?");
  const touch = db.prepare("UPDATE threads SET updatedAt = ? WHERE id = ?");
  const insertEntry = db.prepare(
    `INSERT INTO entries (threadId, kind, author, text, "to", fromThread, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *`,
  );
  const entriesAfter = db.prepare("SELECT * FROM entries WHERE threadId = ? AND id > ? ORDER BY id");
  const insertUsage = db.prepare(
    `INSERT INTO usage (threadId, agent, model, purpose, input, output, cacheRead, cacheWrite, reasoning, createdAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const usageTotals = db.prepare(
    `SELECT threadId AS sessionId, agent, model, purpose, COUNT(*) AS requests, SUM(input) AS input, SUM(output) AS output,
       SUM(cacheRead) AS cacheRead, SUM(cacheWrite) AS cacheWrite, SUM(reasoning) AS reasoning
     FROM usage JOIN threads ON threads.id = usage.threadId WHERE channelId = ?
     GROUP BY threadId, agent, model, purpose ORDER BY threadId, MIN(usage.id)`,
  );

  const readSession = (row: unknown): SessionRow => {
    const { id, channelId, title, updatedAt, state } = row as Omit<SessionRow, "state" | "projectId"> & {
      channelId: number;
      state: string;
    };
    return { id, projectId: channelId, title, updatedAt, state: parseState(state) };
  };
  const readMessage = (row: unknown): Message => {
    const { id, threadId, kind, author, text, to, fromThread, createdAt } = row as Omit<Message, "sessionId" | "fromSession"> & {
      threadId: number;
      fromThread: number | null;
    };
    return { id, sessionId: threadId, kind, author, text, to, fromSession: fromThread, createdAt };
  };

  return {
    // The project of a folder, added when the folder is new.
    projectIn: (folder: string) =>
      ({
        ...(projectByFolder.get(folder) ?? insertProject.get(basename(folder) || folder, folder, new Date().toISOString())),
      }) as ProjectRow,
    projects: () => allProjects.all().map((row) => ({ ...row }) as ProjectRow),
    project(id: number): ProjectRow | undefined {
      const row = oneProject.get(id);
      return row && ({ ...row } as ProjectRow);
    },
    createSession(projectId: number, title: string, state: Partial<SessionState> = {}) {
      const { folder } = oneProject.get(projectId) as ProjectRow;
      return readSession(insertSession.get(title, folder, projectId, JSON.stringify(state), new Date().toISOString()));
    },
    sessions: (): SessionRow[] => allSessions.all().map(readSession),
    sessionsIn: (projectId: number): SessionRow[] => projectSessions.all(projectId).map(readSession),
    session(id: number): SessionRow | undefined {
      const row = oneSession.get(id);
      return row && readSession(row);
    },
    firstMessage: (sessionId: number) => firstMessage.get(sessionId) as Pick<Message, "text" | "createdAt"> | undefined,
    talkCount: (sessionId: number) => (talkCount.get(sessionId) as { count: number }).count,
    // How many sessions agents opened since the user last wrote in a project.
    openedSinceRequest: (projectId: number) => (openedSinceRequest.get(projectId) as { count: number }).count,
    messages: (sessionId: number, after = 0) => entriesAfter.all(sessionId, after).map(readMessage),
    addUsage(sessionId: number, agent: string, purpose: UsageRow["purpose"], model: string | null, tokens: Tokens) {
      const { input, output, cacheRead, cacheWrite, reasoning } = tokens;
      const now = new Date().toISOString();
      insertUsage.run(sessionId, agent, model, purpose, input, output, cacheRead, cacheWrite, reasoning, now);
    },
    usage: (projectId: number) => usageTotals.all(projectId).map((row) => ({ ...row }) as UsageRow),
    // Saves the new state together with the messages that explain it, or neither.
    commit<Result>(sessionId: number, change: (add: (message: NewMessage) => Message) => [SessionState, Result]) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const [state, result] = change(({ kind, author, text, to = null, fromSession = null }) => {
          const now = new Date().toISOString();
          if (kind !== "step" && kind !== "checkpoint") touch.run(now, sessionId);
          return readMessage(insertEntry.get(sessionId, kind, author, text, to, fromSession, now));
        });
        saveState.run(JSON.stringify(state), sessionId);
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

// Threads from before sessions existed are grouped into one project for each folder.
function addProjects(db: DatabaseSync) {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(`
      CREATE TABLE channels (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        folder TEXT NOT NULL,
        createdAt TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS threads_by_channel ON threads(channelId);
    `);
    const folders = db.prepare("SELECT folder, MIN(updatedAt) AS createdAt FROM threads GROUP BY folder ORDER BY MIN(id)").all();
    const insert = db.prepare("INSERT INTO channels (name, folder, createdAt) VALUES (?, ?, ?) RETURNING id");
    const assign = db.prepare("UPDATE threads SET channelId = ? WHERE folder = ?");
    for (const { folder, createdAt } of folders as { folder: string; createdAt: string }[]) {
      assign.run((insert.get(basename(folder) || folder, folder, createdAt) as { id: number }).id, folder);
    }
    const answer = db.prepare("SELECT author, text FROM entries WHERE threadId = ? AND kind = 'chat' AND author != 'You' ORDER BY id DESC LIMIT 1");
    const save = db.prepare("UPDATE threads SET state = ? WHERE id = ?");
    for (const { id, state } of db.prepare("SELECT id, state FROM threads").all() as { id: number; state: string }[]) {
      const last = answer.get(id) as { author: string; text: string } | undefined;
      if (last) save.run(JSON.stringify({ ...JSON.parse(state), answer: last.text, answeredBy: last.author }), id);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export type Store = ReturnType<typeof openStore>;
