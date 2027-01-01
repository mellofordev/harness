import type { AgentName, Entry } from "@harness/contracts";
import type { NewEntry, Store, ThreadState } from "./store.ts";

// Roughly 4,000 tokens.
export const readLimit = 16_000;
// Roughly 8,000 tokens.
export const checkpointThreshold = 32_000;
const recentPosts = 10;
const recentChat = 10;
const recapChatLimit = 2_000;

export type Draft = {
  state: ThreadState;
  add(entry: NewEntry, wake?: AgentName[]): Entry;
};

export function format({ id, kind, author, text, to, task, fromThread }: Entry) {
  const name = author === "You" ? "User" : author;
  if (kind === "notice") return `#${id} ${name} ${text}`;
  const about = task ? `, ${task.done ? "finished " : ""}task ${task.id}` : "";
  const origin = fromThread ? ` in thread ${fromThread}` : "";
  return `#${id} ${name}${origin}${to ? ` to ${to}` : ""}${about}: ${text}`;
}

function shortened(entry: Entry, limit: number) {
  if (entry.text.length <= limit) return entry;
  const rest = entry.text.length - limit;
  return { ...entry, text: `${entry.text.slice(0, limit)}… [${rest} more characters. Call read_chat with after ${entry.id - 1}.]` };
}

function newest(entries: Entry[], keep = (_: Entry) => false) {
  let size = 0;
  const shown = entries
    .toReversed()
    .filter((entry) => keep(entry) || (size += entry.text.length) <= readLimit)
    .toReversed();
  return { shown, hidden: entries.length - shown.length };
}

// The live state of one thread. It is the source of truth while the server runs, and every change
// is saved before anyone can see it.
export class Board {
  state: Readonly<ThreadState>;
  readonly sessions = new Map<string, number>();
  private log: Entry[];

  constructor(
    private threadId: number,
    private store: Store,
    private changed: () => void,
  ) {
    this.state = store.thread(threadId)!.state;
    this.log = store.entries(threadId);
  }

  change<Result>(update: (draft: Draft) => Result) {
    const added: Entry[] = [];
    const { sessions } = this;
    const state = structuredClone(this.state) as ThreadState;
    const result = this.store.commit(this.threadId, (insert) => {
      const result = update({
        state,
        add(entry, wake = []) {
          const saved = insert({ sessionId: sessions.get(entry.author) ?? null, ...entry });
          added.push(saved);
          for (const name of wake) state.agents[name].wake = true;
          return saved;
        },
      });
      return [state, result];
    });
    this.state = state;
    this.log.push(...added);
    this.changed();
    return result;
  }

  add(kind: Entry["kind"], author: string, text: string, wake: AgentName[] = []) {
    return this.change((draft) => draft.add({ kind, author, text }, wake));
  }

  entries(after = 0) {
    return after ? this.log.filter((entry) => entry.id > after) : this.log;
  }

  unread(name: AgentName) {
    return this.entries(this.state.agents[name].cursor).filter(
      ({ kind, author }) => author !== name && kind !== "step" && kind !== "checkpoint",
    );
  }

  takeUnread(name: AgentName) {
    const unread = this.unread(name);
    const { cursor, wake } = this.state.agents[name];
    if (unread.length || wake) {
      this.change(({ state }) => {
        state.agents[name].cursor = unread.at(-1)?.id ?? cursor;
        state.agents[name].wake = false;
      });
    }
    const fromUser = (entry: Entry) => entry.author === "You" && entry.kind === "chat";
    const { shown, hidden } = newest(unread, fromUser);
    const lines = shown.map(format);
    if (hidden) lines.unshift(`${hidden} older messages aren't shown. Call read_board with after ${cursor}.`);
    return { text: lines.join("\n\n"), fromUser: unread.some(fromUser) };
  }

  // The conversation with the user, oldest first, in pages.
  readChat(after = 0) {
    const chat = this.entries(after).filter((entry) => entry.kind === "chat");
    let size = 0;
    const end = chat.findIndex((entry, index) => (size += entry.text.length) > readLimit && index > 0);
    const page = end === -1 ? chat : chat.slice(0, end);
    return [
      ...page.map(format),
      end !== -1 && `More messages follow. Call read_chat with after ${page.at(-1)!.id}.`,
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  private posts(after: number) {
    return this.entries(after).filter((entry) => entry.kind === "board");
  }

  private checkpointText() {
    const { checkpoint } = this.state;
    if (!checkpoint) return "";
    const { text } = this.log.find((entry) => entry.id === checkpoint.entryId)!;
    return `Checkpoint of messages up to #${checkpoint.through}:\n${text}`;
  }

  // Unread posts are left out because the caller delivers them separately.
  read(name: AgentName, after?: number) {
    const unread = new Set(this.unread(name).map((entry) => entry.id));
    const posts = this.posts(after ?? this.state.checkpoint?.through ?? 0).filter((entry) => !unread.has(entry.id));
    let size = 0;
    const end = posts.findIndex((entry, index) => (size += entry.text.length) > readLimit && index > 0);
    const page = end === -1 ? posts : posts.slice(0, end);
    return [
      after === undefined && this.checkpointText(),
      ...page.map(format),
      end !== -1 && `More posts follow. Call read_board with after ${page.at(-1)!.id}.`,
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  recap(name: AgentName) {
    const unread = new Set(this.unread(name).map((entry) => entry.id));
    const chat = this.log
      .filter((entry) => entry.kind === "chat" && !unread.has(entry.id))
      .slice(-recentChat)
      .map((entry) => format(shortened(entry, recapChatLimit)));
    if (!chat.length) return "";
    const earlier = this.log.filter((entry) => entry.kind === "chat" && !unread.has(entry.id)).length - chat.length;
    const posts = this.posts(this.state.checkpoint?.through ?? 0).filter((entry) => !unread.has(entry.id)).length;
    return [
      "You are rejoining this thread in a new session. The conversation with the user so far:",
      earlier > 0 && `${earlier} earlier messages aren't shown. Call read_chat to page through them.`,
      ...chat,
      this.checkpointText(),
      posts && `The board has ${posts} ${this.state.checkpoint ? "later" : "earlier"} posts. Use read_board if you need them.`,
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  handoff(tasks: string) {
    const { shown, hidden } = newest(this.posts(this.state.checkpoint?.through ?? 0));
    return [
      this.checkpointText(),
      tasks,
      "Conversation with the user:",
      ...this.log.filter((entry) => entry.kind === "chat").slice(-recentChat).map(format),
      shown.length > 0 && "Recent messages between agents:",
      hidden > 0 && `${hidden} older messages aren't shown.`,
      ...shown.map(format),
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  // The last message a new checkpoint should cover, or null while the board is short enough.
  checkpointDue() {
    const older = this.posts(this.state.compactedThrough).slice(0, -recentPosts);
    const size = older.reduce((total, entry) => total + entry.text.length, 0);
    return size > checkpointThreshold ? older.at(-1)!.id : null;
  }

  checkpointPrompt(through: number) {
    const after = this.state.checkpoint?.through ?? 0;
    const covered = this.entries(after).filter((entry) => entry.id <= through);
    const { shown, hidden } = newest(covered.filter((entry) => entry.kind === "board" || entry.kind === "chat"));
    return [
      `The board is long. Write a checkpoint that stands in for messages up to #${through} for anyone who joins later.`,
      `Keep what the user asked for and decided, the team's decisions and the reasons for them, findings, files changed and open questions. Cite message numbers, like #12, so readers can look up the original. Leave out task status, which is tracked separately. Use plain text without Markdown, under 4000 characters. Call read_board or read_chat to look up anything not shown here.`,
      this.checkpointText() && `Build on the previous one.\n\n${this.checkpointText()}`,
      hidden > 0 && `${hidden} earlier messages aren't shown.`,
      shown.length > 0 && `Messages to cover:\n\n${shown.map(format).join("\n\n")}`,
      "Reply with only the checkpoint.",
    ]
      .filter(Boolean)
      .join("\n\n");
  }
}
