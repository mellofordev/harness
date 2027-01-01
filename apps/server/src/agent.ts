import type { AgentName, AgentStatus } from "@harness/contracts";
import { SetupError, type AgentProvider, type AgentSession } from "@harness/providers";
import { isRequest, type Board, type Draft } from "./board.ts";
import type { Session } from "./session.ts";
import { shorten } from "./summaries.ts";
import { boardTools } from "./tools.ts";

const startupLimit = 30_000;
const turnLimit = 30 * 60_000;
// Below the 60 seconds that MCP clients commonly allow for a tool call.
const waitLimit = 50_000;
const interruptLimit = 5_000;
const handoverLimit = 5 * 60_000;
// Keeps agents from waking each other forever.
const turnsPerRequest = 12;
// An agent whose context holds more than this carries on in a new connection. Long contexts cost more
// on every request and make agents miss things well before the window is full.
const contextShare = 0.6;
const contextLimit = 200_000;
// After this many messages in one turn, the rest arrive with the next board tool call or turn.
const steerLimit = 20;

const handover = `Your context is nearly full, so you'll carry on in a new session that remembers only the message board and what you write now. Write notes for yourself. Only you will see them, so include everything you'll need: what you were asked to keep in mind, what you're working on and how far you got, what you found or ruled out and how you know, which files matter, and what you planned to do next. Leave out what the board already says. Use plain text, under 4000 characters, don't use tools, and reply with only the notes.`;

// One agent in a session: its connection, its turns and the messages that reach it.
export class Agent {
  error?: string;
  private current: AgentStatus["state"] = "idle";
  private connection?: AgentSession;
  private controller?: AbortController;
  private timer?: NodeJS.Timeout;
  private resume?: () => void;
  private steersLeft = 0;
  private steering = false;
  private context?: { used: number; size: number };
  // Set while the agent writes notes for its next connection.
  private handingOver?: (notes: string) => void;
  // Messages added to the running turn that the agent may not have read yet.
  private unconfirmed?: { cursor: number; wake: boolean; request: boolean };

  constructor(
    readonly name: AgentName,
    private provider: AgentProvider,
    private session: Session,
    private board: Board,
  ) {}

  get state() {
    return this.current;
  }

  private set state(state: AgentStatus["state"]) {
    if (this.current === state) return;
    this.current = state;
    this.session.changed();
  }

  get busy() {
    return this.state === "starting" || this.state === "working";
  }

  get active() {
    return this.busy || this.state === "waiting";
  }

  get status(): AgentStatus {
    return { name: this.name, state: this.state, error: this.error, context: this.fullness };
  }

  private get fullness() {
    return this.context && Math.round((this.context.used / this.context.size) * 100) / 100;
  }

  private get crowded() {
    return Boolean(this.context && this.context.used > Math.min(this.context.size * contextShare, contextLimit));
  }

  private get inbox() {
    return this.board.agent(this.name);
  }

  // A request that may not have been read yet, so an answer given now doesn't cover it.
  get missedRequest() {
    return Boolean(this.unconfirmed?.request) || this.board.unread(this.name).some(isRequest);
  }

  // Adds new messages to a tool result. Reading them shows that the turn saw what was steered into it.
  withUnread(result: string) {
    this.unconfirmed = undefined;
    const unread = this.board.takeUnread(this.name);
    return unread ? `${result}\n\nNew messages:\n\n${unread}` : result;
  }

  checkInbox() {
    if (this.state === "waiting" && this.inbox.wake) this.resume?.();
    if (this.state === "working" && this.inbox.wake) return void this.steer();
    if (this.state !== "idle" || !this.inbox.wake) return;
    // Whoever is asked to answer gets a turn even after the limit.
    if (this.board.state.closer !== this.name && this.inbox.turns >= turnsPerRequest) {
      if (this.inbox.turns > turnsPerRequest) return;
      this.board.change(({ state, add }) => {
        state.agents[this.name]!.turns++;
        add({ kind: "notice", author: this.name, text: "reached the turn limit. Send a message to continue." });
      });
      return;
    }
    void this.startTurn();
  }

  releaseWait() {
    this.resume?.();
  }

  // Delivers new messages to an agent in the middle of its turn.
  async steer() {
    const { connection } = this;
    if (!this.busy || !connection?.steer || this.steering || this.handingOver || !this.steersLeft) return;
    this.steering = true;
    this.steersLeft--;
    const { cursor, wake } = this.inbox;
    const request = this.board.unread(this.name).some(isRequest);
    const text = this.board.takeUnread(this.name);
    const taken = await connection
      .steer(`New messages arrived while you work. Carry on if they don't change what you're doing.\n\n${text}`)
      .catch(() => false);
    this.steering = false;
    if (this.session.closed) return;
    if (this.connection !== connection) return this.markUnread(cursor, wake);
    if (taken && this.state !== "idle") {
      const { unconfirmed: earlier } = this;
      this.unconfirmed = {
        cursor: earlier?.cursor ?? cursor,
        wake: wake || Boolean(earlier?.wake),
        request: request || Boolean(earlier?.request),
      };
    } else {
      this.steersLeft = 0;
      this.markUnread(cursor, wake);
    }
    this.session.settle();
  }

  private markUnread(cursor: number, wake: boolean) {
    this.board.change(({ state }) => {
      const agent = state.agents[this.name];
      if (!agent) return;
      agent.cursor = Math.min(agent.cursor, cursor);
      agent.wake ||= wake;
    });
  }

  // An agent can accept a message as its turn ends and never read it, so what wasn't followed by
  // any work is delivered again.
  private returnUnconfirmed() {
    const { unconfirmed } = this;
    this.unconfirmed = undefined;
    if (unconfirmed) this.markUnread(unconfirmed.cursor, unconfirmed.wake);
  }

  // Replaces a connection whose context is crowded with a new one that starts from the board and the
  // agent's own notes. False means the turn shouldn't go ahead.
  private async handOver(connection: AgentSession) {
    this.state = "working";
    const notes = await new Promise<string>((resolve) => {
      this.handingOver = resolve;
      this.timer = setTimeout(() => resolve(""), handoverLimit);
      connection.send(handover).catch(() => resolve(""));
    });
    this.handingOver = undefined;
    if (this.session.closed || this.connection !== connection) return false;
    this.board.change(({ state, add }) => {
      const agent = state.agents[this.name]!;
      if (notes) agent.notes = { text: shorten(notes), through: agent.cursor };
      add({ kind: "notice", author: this.name, text: "compacted its context and carries on with its notes" });
    });
    this.close();
    return !this.board.state.paused;
  }

  private async startTurn() {
    if (this.connection && this.crowded && !(await this.handOver(this.connection))) return this.session.settle();
    this.controller ??= new AbortController();
    const { signal } = this.controller;
    try {
      let recap = "";
      if (!this.connection) {
        recap = this.board.recap(this.name);
        await this.connect(signal);
        if (signal.aborted) return;
        if (!this.inbox.wake) {
          this.state = "idle";
          return this.session.settle();
        }
      }
      this.board.change(({ state }) => void state.agents[this.name]!.turns++);
      const unread = this.board.takeUnread(this.name);
      await this.send([recap, unread, this.session.situation(this.name)]);
    } catch (cause) {
      if (signal.aborted) return;
      console.error(`${this.name}:`, cause);
      this.fail(
        cause instanceof SetupError ? cause.message : "Could not start a turn. Check the CLI and your subscription login.",
      );
    }
  }

  private async connect(signal: AbortSignal) {
    this.state = "starting";
    this.timer = setTimeout(() => this.fail("Startup timed out. Check the CLI and your login."), startupLimit);
    const connection = await this.provider.open({
      cwd: this.session.cwd,
      instructions: this.session.instructions(this.name),
      tools: boardTools(this, this.session),
      web: true,
      signal,
    });
    if (signal.aborted) return void connection.close();
    this.connection = connection;
    clearTimeout(this.timer);
    void this.listen(connection, signal);
  }

  private async send(parts: string[]) {
    this.state = "working";
    this.steersLeft = 0;
    this.timer = setTimeout(() => this.fail("The turn took longer than 30 minutes."), turnLimit);
    await this.connection!.send(parts.filter(Boolean).join("\n\n"));
    this.steersLeft = steerLimit;
    this.checkInbox();
  }

  private async listen(connection: AgentSession, signal: AbortSignal) {
    try {
      for await (const event of connection.events) {
        if (signal.aborted) return;
        if (this.handingOver && (event.type === "error" || event.type === "turn.ended")) {
          this.handingOver(event.type === "turn.ended" ? event.text.trim() : "");
          continue;
        }
        if (event.type === "error") return this.fail(event.message);
        if (event.type === "context") {
          const before = this.fullness;
          this.context = { used: event.used, size: event.size };
          if (this.fullness !== before) this.session.changed();
        }
        if (event.type === "step") {
          this.unconfirmed = undefined;
          this.board.add("step", this.name, `${event.failed ? "Failed: " : ""}${event.text}`.slice(0, 600));
        }
        if (event.type === "usage") {
          const purpose = this.handingOver ? "checkpoint" : "turn";
          for (const { model, tokens } of event.models) {
            this.session.store.addUsage(this.session.id, this.name, purpose, model, tokens);
          }
        }
        if (event.type === "turn.ended" && this.state !== "idle") {
          this.endTurn(event.text.trim(), event.outcome === "completed");
        }
      }
      if (this.handingOver) return this.handingOver("");
      if (!signal.aborted) this.fail("The connection closed unexpectedly.");
    } catch (cause) {
      if (signal.aborted) return;
      console.error(`${this.name}:`, cause);
      this.fail("The agent stopped unexpectedly. Check the CLI and your login.");
    }
  }

  private endTurn(text: string, completed: boolean) {
    clearTimeout(this.timer);
    this.resume?.();
    if (completed && this.connection?.readsSteers) this.unconfirmed = undefined;
    this.returnUnconfirmed();
    if (completed && this.board.change((draft) => this.closeOut(draft, text))) this.session.answered(this.name, text);
    this.state = "idle";
    this.session.settle();
  }

  // Only the last one left answers with the text that ends its turn. Returns whether it did.
  private closeOut({ state, add }: Draft, text: string) {
    const alone = Object.keys(state.agents).length === 1 && !this.session.waiting;
    if (!state.owesAnswer || (state.closer !== this.name && !alone)) return false;
    if (text) add({ kind: "chat", author: this.name, text });
    state.owesAnswer = this.missedRequest;
    state.answeredBy = text && !state.owesAnswer ? this.name : null;
    state.closer = null;
    return Boolean(text);
  }

  wait() {
    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => this.resume?.(), waitLimit);
      this.resume = () => {
        clearTimeout(timer);
        this.resume = undefined;
        if (this.state === "waiting") this.state = "working";
        resolve();
      };
      this.state = "waiting";
      this.session.settle();
    });
  }

  interrupt() {
    if (!this.active) return;
    this.resume?.();
    if (this.state === "starting" || !this.connection) return this.close();
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.close();
      this.session.settle();
    }, interruptLimit);
    this.connection.interrupt().catch(() => this.close());
  }

  private fail(message: string) {
    this.close();
    this.error = message;
    this.state = "error";
    this.session.agentFailed(this.name, message);
  }

  reset() {
    if (this.state !== "error") return;
    this.error = undefined;
    this.state = "idle";
  }

  close() {
    clearTimeout(this.timer);
    this.returnUnconfirmed();
    this.controller?.abort();
    this.controller = undefined;
    void this.connection?.close().catch(() => {});
    this.connection = undefined;
    this.context = undefined;
    this.handingOver?.("");
    this.state = "idle";
    this.resume?.();
  }
}
