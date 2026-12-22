import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AgentName, Entry } from "@harness/contracts";

type ThreadRow = {
  id: number;
  title: string;
  lead: AgentName | null;
  folder: string;
  running: number;
  updatedAt: string;
};
export type NewEntry = Pick<Entry, "kind" | "author" | "text">;

export function openStore(path: string) {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS threads (
      id INTEGER PRIMARY KEY,
      title TEXT NOT NULL,
      lead TEXT,
      folder TEXT NOT NULL,
      running INTEGER NOT NULL DEFAULT 0,
      updatedAt TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS entries (
      id INTEGER PRIMARY KEY,
      threadId INTEGER NOT NULL REFERENCES threads(id),
      kind TEXT NOT NULL,
      author TEXT NOT NULL,
      text TEXT NOT NULL,
      createdAt TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS entries_by_thread ON entries(threadId, id);
  `);

  const insertThread = db.prepare(
    "INSERT INTO threads (title, folder, updatedAt) VALUES (?, ?, ?) RETURNING *",
  );
  const allThreads = db.prepare("SELECT * FROM threads ORDER BY updatedAt DESC, id DESC");
  const oneThread = db.prepare("SELECT * FROM threads WHERE id = ?");
  const setLead = db.prepare("UPDATE threads SET lead = ? WHERE id = ?");
  const setRunning = db.prepare("UPDATE threads SET running = ? WHERE id = ?");
  const touch = db.prepare("UPDATE threads SET updatedAt = ? WHERE id = ?");
  const insertEntry = db.prepare(
    "INSERT INTO entries (threadId, kind, author, text, createdAt) VALUES (?, ?, ?, ?, ?) RETURNING *",
  );
  const entriesAfter = db.prepare("SELECT * FROM entries WHERE threadId = ? AND id > ? ORDER BY id");

  return {
    createThread(title: string, folder: string) {
      return insertThread.get(title, folder, new Date().toISOString()) as ThreadRow;
    },
    threads: () => allThreads.all() as ThreadRow[],
    thread: (id: number) => oneThread.get(id) as ThreadRow | undefined,
    setLead: (id: number, lead: AgentName | null) => void setLead.run(lead, id),
    setRunning: (id: number, running: boolean) => void setRunning.run(Number(running), id),
    add(threadId: number, { kind, author, text }: NewEntry) {
      const now = new Date().toISOString();
      if (kind !== "step") touch.run(now, threadId);
      return insertEntry.get(threadId, kind, author, text, now) as Entry;
    },
    entries: (threadId: number, after = 0) => entriesAfter.all(threadId, after) as Entry[],
    close: () => db.close(),
  };
}

export type Store = ReturnType<typeof openStore>;
