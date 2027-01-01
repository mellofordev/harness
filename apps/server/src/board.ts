import type { AgentName, Message } from "@harness/contracts";
import { newcomer, type NewMessage, type SessionState, type Store } from "./store.ts";

// Roughly 4,000 tokens.
export const readLimit = 16_000;
// Roughly 8,000 tokens.
export const checkpointThreshold = 32_000;
const recentTalk = 10;
const recapLimit = 2_000;

export type Draft = {
  state: SessionState;
  add(message: NewMessage, wake?: AgentName[]): Message;
};

// A message that this session has to answer.
export const isRequest = ({ kind, author, fromSession }: Message) =>
  kind === "chat" && author === "You" && fromSession === null;

export const isTalk = ({ kind }: Message) => kind === "chat" || kind === "board";

export function format({ id, kind, author, text, to, fromSession }: Message) {
  const name = author === "You" ? "User" : author;
  if (kind === "notice") return `#${id} ${name} ${text}`;
  const origin = fromSession ? ` in session ${fromSession}` : "";
  return `#${id} ${name}${origin}${to ? ` to ${to}` : ""}: ${text}`;
}

function shortened(message: Message, limit: number) {
  if (message.text.length <= limit) return message;
  const rest = message.text.length - limit;
  return { ...message, text: `${message.text.slice(0, limit)}… [${rest} more characters. Call read_board with after ${message.id - 1}.]` };
}

function newest(messages: Message[], keep = (_: Message) => false) {
  let size = 0;
  const shown = messages
    .toReversed()
    .filter((message) => keep(message) || (size += message.text.length) <= readLimit)
    .toReversed();
  return { shown, hidden: messages.length - shown.length };
}

// The first page of messages, and a pointer to the rest when there is more.
export function paged(messages: Message[], line: (message: Message) => string, tool: string) {
  let size = 0;
  const end = messages.findIndex((message, index) => (size += message.text.length) > readLimit && index > 0);
  const page = end === -1 ? messages : messages.slice(0, end);
  return [...page.map(line), end !== -1 && `More messages follow. Call ${tool} with after ${page.at(-1)!.id}.`]
    .filter(Boolean)
    .join("\n\n");
}

// The live state of one session. It is the source of truth while the server runs, and every change
// is saved before anyone can see it.
export class Board {
  state: Readonly<SessionState>;
  private log: Message[];

  constructor(
    private sessionId: number,
    private store: Store,
    private changed: () => void,
  ) {
    this.state = store.session(sessionId)!.state;
    this.log = store.messages(sessionId);
  }

  change<Result>(update: (draft: Draft) => Result) {
    const added: Message[] = [];
    const state = structuredClone(this.state) as SessionState;
    const result = this.store.commit(this.sessionId, (insert) => {
      const result = update({
        state,
        add(message, wake = []) {
          const saved = insert(message);
          added.push(saved);
          for (const name of wake) if (state.agents[name]) state.agents[name].wake = true;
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

  add(kind: Message["kind"], author: string, text: string, wake: AgentName[] = []) {
    return this.change((draft) => draft.add({ kind, author, text }, wake));
  }

  messages(after = 0) {
    return after ? this.log.filter((message) => message.id > after) : this.log;
  }

  agent(name: AgentName) {
    return this.state.agents[name] ?? newcomer();
  }

  unread(name: AgentName) {
    // An agent of the same name in another session is someone else.
    return this.messages(this.agent(name).cursor).filter(
      (message) =>
        (isTalk(message) || message.kind === "notice") && (message.author !== name || message.fromSession !== null),
    );
  }

  takeUnread(name: AgentName) {
    const unread = this.unread(name);
    const { cursor, wake } = this.agent(name);
    if (unread.length || wake) {
      this.change(({ state }) => {
        state.agents[name]!.cursor = unread.at(-1)?.id ?? cursor;
        state.agents[name]!.wake = false;
      });
    }
    const { shown, hidden } = newest(unread, (message) => message.author === "You" && message.kind === "chat");
    const lines = shown.map(format);
    if (hidden) lines.unshift(`${hidden} older messages aren't shown. Call read_board with after ${cursor}.`);
    return lines.join("\n\n");
  }

  private talk(after: number) {
    return this.messages(after).filter(isTalk);
  }

  private checkpointText() {
    const { checkpoint } = this.state;
    if (!checkpoint) return "";
    const { text } = this.log.find((message) => message.id === checkpoint.entryId)!;
    return `Checkpoint of messages up to #${checkpoint.through}:\n${text}`;
  }

  // Unread messages are left out because the caller delivers them separately.
  read(name: AgentName, after?: number) {
    const unread = new Set(this.unread(name).map((message) => message.id));
    const messages = this.talk(after ?? this.state.checkpoint?.through ?? 0).filter(({ id }) => !unread.has(id));
    return [after === undefined && this.checkpointText(), paged(messages, format, "read_board")].filter(Boolean).join("\n\n");
  }

  // What an agent needs to carry on in a new connection that remembers nothing.
  recap(name: AgentName) {
    const unread = new Set(this.unread(name).map((message) => message.id));
    const seen = this.talk(0).filter(({ id }) => !unread.has(id));
    if (!seen.length) return "";
    const chat = seen.filter(({ kind }) => kind === "chat");
    const shown = chat.slice(-recentTalk);
    if (chat.length > shown.length) shown.unshift(chat[0]!);
    const { notes } = this.agent(name);
    const through = this.state.checkpoint?.through ?? 0;
    const others = seen.filter(({ id, kind }) => id > through && kind === "board").length;
    return [
      "You're coming back to this session and remember nothing of it. What the user wrote and the answers so far:",
      ...shown.map((message) => format(shortened(message, recapLimit))),
      this.checkpointText(),
      notes && `Your own notes from when your context was compacted, after message #${notes.through}:\n${notes.text}`,
      others && `The board has ${others} ${this.state.checkpoint ? "later" : "other"} messages. Use read_board if you need them.`,
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  // The last message a new checkpoint should cover, or null while the board is short enough.
  checkpointDue() {
    const older = this.talk(this.state.compactedThrough).slice(0, -recentTalk);
    const size = older.reduce((total, message) => total + message.text.length, 0);
    return size > checkpointThreshold ? older.at(-1)!.id : null;
  }

  checkpointPrompt(through: number) {
    const { shown, hidden } = newest(this.talk(this.state.checkpoint?.through ?? 0).filter(({ id }) => id <= through));
    return [
      `The board is long. Write a checkpoint that stands in for messages up to #${through} for anyone who joins later.`,
      `Keep what the user asked for and decided, what the agents decided and why, findings and how they're known, what failed, files changed and open questions. Cite message numbers, like #12, so readers can look up the original. Use plain text without Markdown, under 4000 characters. Call read_board to look up anything not shown here.`,
      this.checkpointText() && `Build on the previous one.\n\n${this.checkpointText()}`,
      hidden > 0 && `${hidden} earlier messages aren't shown.`,
      shown.length > 0 && `Messages to cover:\n\n${shown.map(format).join("\n\n")}`,
      "Reply with only the checkpoint.",
    ]
      .filter(Boolean)
      .join("\n\n");
  }
}
