import type { AgentName } from "@harness/contracts";
import { defineTool, type AgentProvider } from "@harness/providers";
import { z } from "zod";
import { Agent } from "./agent.ts";
import { Board, type Draft } from "./board.ts";
import type { Projects } from "./project.ts";
import { instructionsFor } from "./instructions.ts";
import { newcomer, type Store } from "./store.ts";
import { shorten, writeSummary } from "./summaries.ts";

export type Providers = Record<AgentName, AgentProvider>;

const idleLimit = 10 * 60_000;

// One session: its message board and the agents working on it. It decides who to wake.
export class Session {
  readonly board: Board;
  readonly projectId: number;
  closed = false;
  private agents: Agent[] = [];
  private idleTimer?: NodeJS.Timeout;
  private checkpointing = false;
  private stopSummaries = new AbortController();

  constructor(
    readonly id: number,
    readonly cwd: string,
    readonly store: Store,
    private providers: Providers,
    readonly changed: () => void,
    readonly projects: Projects,
  ) {
    this.board = new Board(id, store, changed);
    this.projectId = store.session(id)!.projectId;
    this.seat();
  }

  private seat() {
    this.agents = this.names.map(
      (name) => this.agents.find((agent) => agent.name === name) ?? new Agent(name, this.providers[name], this, this.board),
    );
  }

  get names() {
    return Object.keys(this.board.state.agents) as AgentName[];
  }

  get running() {
    return this.agents.some((agent) => agent.active);
  }

  // True while sessions opened from this one still owe it an answer.
  get waiting() {
    return this.projects.owed(this.id);
  }

  get status() {
    return this.agents.map((agent) => agent.status);
  }

  othersBusy(agent: Agent) {
    return this.agents.some((other) => other !== agent && other.busy);
  }

  stopped(name: AgentName) {
    return this.agents.find((agent) => agent.name === name)?.error ?? null;
  }

  instructions(name: AgentName) {
    return instructionsFor(name, this.names.filter((other) => other !== name), this.id);
  }

  // What an agent is told at the start of a turn, after the new messages.
  situation(name: AgentName) {
    const { answeredBy, closer } = this.board.state;
    const sessions = this.projects.list(this.id);
    if (closer === name) {
      return [
        "Everyone has stopped and nobody has answered. Don't start new work. Call answer now, using what's on the board, and say what is still unproven or unfinished.",
        sessions,
      ].join("\n\n");
    }
    return [answeredBy && `${answeredBy === name ? "You have" : `${answeredBy} has`} already answered.`, sessions]
      .filter(Boolean)
      .join("\n\n");
  }

  // Starts on a message that needs an answer, and returns it.
  ask(author: string, text: string, { fromSession = null, agents }: { fromSession?: number | null; agents: AgentName[] }) {
    for (const agent of this.agents) agent.reset();
    const message = this.board.change(({ state, add }) => {
      for (const name of agents) state.agents[name] ??= newcomer();
      for (const agent of Object.values(state.agents)) agent.turns = 0;
      this.expectAnswer(state);
      return add({ kind: "chat", author, text, fromSession }, Object.keys(state.agents) as AgentName[]);
    });
    this.seat();
    this.settle();
    return message;
  }

  private expectAnswer(state: Draft["state"]) {
    state.paused = false;
    state.owesAnswer = true;
    state.answeredBy = null;
    state.closer = null;
  }

  // Passes on a message from an agent in another session.
  receive(from: number, author: string, text: string) {
    this.board.change(({ state, add }) => {
      add({ kind: "board", author, text, fromSession: from }, state.paused ? [] : this.names);
    });
    this.settle();
  }

  // Another session asks this one, which had finished, for more.
  reopen(from: number, author: string, text: string) {
    for (const agent of this.agents) agent.reset();
    this.board.change(({ state, add }) => {
      this.expectAnswer(state);
      state.due = { session: from, agent: author };
      add({ kind: "board", author, text, fromSession: from }, this.names);
    });
    this.settle();
  }

  // The answer of a session opened from this one. It wakes the agent that asked for it.
  hear(from: number, author: string, text: string, asker: string) {
    this.board.change(({ state, add }) => {
      const chosen = this.names.find((name) => name === asker && this.stopped(name) === null);
      add({ kind: "board", author, text, fromSession: from }, state.paused ? [] : chosen ? [chosen] : this.names);
      if (state.paused) return;
      // What was answered before this came in may no longer hold.
      this.expectAnswer(state);
    });
    this.settle();
  }

  // The user wrote in the session this one was opened from. It reaches agents in the middle of their
  // work and wakes nobody.
  overhear(text: string, from: number) {
    this.board.change(({ add }) => void add({ kind: "chat", author: "You", text, fromSession: from }));
    for (const agent of this.agents) void agent.steer();
  }

  // Keeps the answer and passes it on to whoever waits for it. Returns whether someone did.
  answered(author: string, text: string) {
    const { due } = this.board.state;
    this.board.change(({ state }) => {
      state.answer = text;
      state.due = null;
    });
    if (due) this.projects.deliver(due, this.id, author, text);
    return due !== null;
  }

  // Tells whoever waits for this session that no answer will come.
  private giveUp() {
    const { due, paused } = this.board.state;
    if (!due || this.running || this.waiting) return;
    this.board.change(({ state }) => void (state.due = null));
    const errors = this.agents.filter((agent) => agent.error).map((agent) => `${agent.name}: ${agent.error}`);
    const reason = paused ? "The user stopped this session." : "This session stopped without an answer.";
    this.projects.deliver(due, this.id, this.names[0]!, [reason, ...errors].join(" "));
  }

  agentFailed(name: AgentName, message: string) {
    this.board.change(({ state, add }) => {
      state.agents[name]!.wake = false;
      if (state.closer === name) state.closer = null;
      if (state.answeredBy === name) state.answeredBy = null;
      add({ kind: "notice", author: name, text: `stopped. ${message}` });
    });
    this.settle();
  }

  settle() {
    if (this.closed) return;
    if (!this.board.state.paused) {
      for (const agent of this.agents) agent.checkInbox();
      this.askForAnswer();
    }
    for (const agent of this.agents) if (!this.othersBusy(agent)) agent.releaseWait();
    if (!this.running) this.writeCheckpointWhenDue();
    const { running } = this;
    if (running !== this.board.state.running) this.board.change(({ state }) => void (state.running = running));
    clearTimeout(this.idleTimer);
    if (running) return;
    this.giveUp();
    this.idleTimer = setTimeout(() => {
      for (const agent of this.agents) if (agent.state === "idle") agent.close();
    }, idleLimit);
    this.idleTimer.unref();
  }

  // Everyone can stop while expecting someone else to answer.
  private askForAnswer() {
    const { state } = this.board;
    if (this.running || this.waiting || !state.owesAnswer || state.closer) return;
    const able = this.agents.filter((agent) => agent.state === "idle").map((agent) => agent.name);
    const last = this.board.messages().findLast(({ kind, author, fromSession }) => kind === "board" && !fromSession && able.some((name) => name === author));
    const closer = able.find((name) => name === last?.author) ?? able[0];
    if (!closer) return;
    this.board.change(({ state, add }) => {
      state.closer = closer;
      add({ kind: "notice", author: "Harness", text: `asked ${closer} to answer, because everyone had stopped` }, [closer]);
    });
    this.agents.find((agent) => agent.name === closer)!.checkInbox();
  }

  private writeCheckpointWhenDue() {
    const writer = this.agents.find((agent) => agent.state === "idle");
    const through = this.board.checkpointDue();
    if (!writer || through === null || this.board.state.paused || this.checkpointing) return;
    void this.writeCheckpoint(writer.name, through);
  }

  private async writeCheckpoint(name: AgentName, through: number) {
    this.checkpointing = true;
    this.board.change(({ state }) => void (state.compactedThrough = through));
    const read = defineTool({
      name: "read_board",
      description: "Read the board, oldest first. Without after, it starts with the latest checkpoint.",
      input: z.object({ after: z.int().nonnegative().optional() }),
      run: async ({ after }) => this.board.read(name, after) || "No earlier messages.",
    });
    try {
      const text = await writeSummary({
        provider: this.providers[name],
        cwd: this.cwd,
        prompt: this.board.checkpointPrompt(through),
        tools: [read],
        signal: this.stopSummaries.signal,
        onUsage: (models) => {
          for (const { model, tokens } of models) this.store.addUsage(this.id, name, "checkpoint", model, tokens);
        },
      });
      if (text && !this.closed) {
        this.board.change(({ state, add }) => {
          const { id } = add({ kind: "checkpoint", author: name, text: shorten(text) });
          state.checkpoint = { entryId: id, through };
        });
      }
    } finally {
      this.checkpointing = false;
    }
  }

  stop() {
    if (!this.running && !this.waiting) return;
    this.board.change(({ state, add }) => {
      state.paused = true;
      add({ kind: "notice", author: "You", text: "stopped the agents" });
    });
    for (const agent of this.agents) agent.interrupt();
    this.settle();
  }

  close() {
    this.closed = true;
    this.stopSummaries.abort();
    clearTimeout(this.idleTimer);
    for (const agent of this.agents) agent.close();
  }
}
