import { relative, resolve } from "node:path";
import { agentNames, type AgentName, type AgentStatus, type Choices, type Task } from "@harness/contracts";
import { defineTool, SetupError, type AgentProvider, type AgentSession } from "@harness/providers";
import { z } from "zod";
import { Board, type Draft } from "./board.ts";
import { instructionsFor } from "./instructions.ts";
import { readProject } from "./project.ts";
import type { Place, Store } from "./store.ts";

export type Providers = Record<AgentName, AgentProvider>;

const startupLimit = 30_000;
const turnLimit = 30 * 60_000;
// Below the 60 seconds that MCP clients commonly allow for a tool call.
const waitLimit = 50_000;
const interruptLimit = 5_000;
const idleLimit = 10 * 60_000;
const checkpointSize = 6_000;
export const turnsPerMessage = 12;

const post = z.string().trim().min(1).max(4000);

function overlaps(a: string, b: string) {
  return a === b || a === "." || b === "." || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

class Member {
  error?: string;
  private current: AgentStatus["state"] = "idle";
  private session?: AgentSession;
  private controller?: AbortController;
  private timer?: NodeJS.Timeout;
  private resume?: () => void;
  private fromUser = false;
  private replied = false;
  private checkpointing: number | null = null;
  private applied = "";
  private sessionId?: number;

  constructor(
    readonly name: AgentName,
    private provider: AgentProvider,
    private team: Team,
    private board: Board,
  ) {}

  get state() {
    return this.current;
  }

  private set state(state: AgentStatus["state"]) {
    if (this.current === state) return;
    this.current = state;
    this.team.changed();
  }

  get busy() {
    return this.state === "starting" || this.state === "working";
  }

  get leads() {
    return this.board.state.lead === this.name;
  }

  private get inbox() {
    return this.board.state.agents[this.name];
  }

  private takeUnread() {
    const { text, fromUser } = this.board.takeUnread(this.name);
    if (fromUser) {
      this.fromUser = true;
      this.replied = false;
    }
    return text;
  }

  checkInbox() {
    if (this.state === "waiting" && this.inbox.wake) this.resume?.();
    if (this.state !== "idle" || !this.inbox.wake) return;
    if (this.inbox.turns >= turnsPerMessage) {
      if (this.inbox.turns > turnsPerMessage) return;
      this.board.change(({ state, add }) => {
        state.agents[this.name].turns++;
        add({ kind: "notice", author: this.name, text: "reached the turn limit. Send a message to continue." });
      });
      return;
    }
    void this.startTurn();
  }

  releaseWait() {
    this.resume?.();
  }

  private async startTurn() {
    this.controller ??= new AbortController();
    const { signal } = this.controller;
    try {
      let recap = "";
      if (!this.session) {
        recap = this.board.recap(this.name);
        await this.openSession(signal);
        if (signal.aborted) return;
        if (!this.inbox.wake) {
          this.state = "idle";
          return this.team.settle();
        }
      }
      this.fromUser = false;
      this.replied = false;
      this.board.change(({ state }) => void state.agents[this.name].turns++);
      const role = this.leads ? "You lead this task." : `${this.board.state.lead} leads this task.`;
      await this.send([recap, this.takeUnread(), role, this.team.openTasks(this.name)]);
    } catch (cause) {
      this.startFailed(cause, signal);
    }
  }

  async writeCheckpoint(through: number) {
    this.controller ??= new AbortController();
    const { signal } = this.controller;
    this.checkpointing = through;
    try {
      this.board.change(({ state }) => void (state.compactedThrough = through));
      if (!this.session) await this.openSession(signal);
      if (signal.aborted) return;
      await this.send([this.board.checkpointPrompt(through)]);
    } catch (cause) {
      this.startFailed(cause, signal);
    }
  }

  private async openSession(signal: AbortSignal) {
    this.state = "starting";
    this.timer = setTimeout(
      () => this.fail("Startup timed out. Check the CLI and your login."),
      startupLimit,
    );
    const session = await this.provider.open({
      cwd: this.team.cwd,
      instructions: instructionsFor(this.name),
      tools: this.tools(),
      signal,
    });
    if (signal.aborted) return void session.close();
    this.session = session;
    clearTimeout(this.timer);
    const place = this.team.place;
    if (place) {
      this.sessionId = this.team.store.startSession({ ...place, agent: this.name, source: "harness", threadId: this.team.id });
      this.board.sessions.set(this.name, this.sessionId);
    }
    void this.listen(session, signal);
  }

  private async send(parts: string[]) {
    this.state = "working";
    this.timer = setTimeout(() => this.fail("The turn took longer than 30 minutes."), turnLimit);
    const choice = this.board.state.choices[this.name];
    if (choice && this.applied !== JSON.stringify(choice)) {
      await this.session!.choose(choice);
      this.applied = JSON.stringify(choice);
    }
    await this.session?.send(parts.filter(Boolean).join("\n\n"));
  }

  private startFailed(cause: unknown, signal: AbortSignal) {
    if (signal.aborted) return;
    console.error(`${this.name}:`, cause);
    this.fail(
      cause instanceof SetupError
        ? cause.message
        : "Could not start a turn. Check the CLI and your subscription login.",
    );
  }

  private async listen(session: AgentSession, signal: AbortSignal) {
    try {
      for await (const event of session.events) {
        if (signal.aborted) return;
        if (event.type === "error") return this.fail(event.message);
        if (event.type === "step") this.board.add("step", this.name, event.text.slice(0, 600));
        if (event.type === "usage") {
          const purpose = this.checkpointing === null ? "turn" : "checkpoint";
          const chosen = this.board.state.choices[this.name]?.model ?? null;
          for (const { model, tokens } of event.models) {
            this.team.store.addUsage(this.team.id, this.name, purpose, model ?? chosen, tokens);
          }
        }
        if (event.type === "turn.ended" && this.state !== "idle") {
          this.endTurn(event.text.trim(), event.outcome === "completed");
        }
      }
      if (!signal.aborted) this.fail("The session closed unexpectedly.");
    } catch (cause) {
      if (signal.aborted) return;
      console.error(`${this.name}:`, cause);
      this.fail("The session stopped unexpectedly. Check the CLI and your login.");
    }
  }

  private endTurn(text: string, completed: boolean) {
    clearTimeout(this.timer);
    this.resume?.();
    const through = this.checkpointing;
    this.checkpointing = null;
    if (completed) {
      this.board.change((draft) => {
        if (through !== null) this.saveCheckpoint(draft, text, through);
        else {
          if (draft.state.lead === this.name) this.answerUser(draft, text);
          this.reportUnfinished(draft, text);
        }
      });
    }
    this.state = "idle";
    this.team.settle();
  }

  private saveCheckpoint({ state, add }: Draft, text: string, through: number) {
    if (!text) return;
    const entry = add({ kind: "checkpoint", author: this.name, text: text.slice(0, checkpointSize) });
    state.checkpoint = { entryId: entry.id, through };
  }

  // The turn's final text stands in for a reply_to_user call that the lead forgot.
  private answerUser({ state, add }: Draft, text: string) {
    const delegated = state.tasks.some((task) => !task.done && task.owner !== this.name);
    const due = state.owesReply && !this.replied && (this.fromUser || !delegated);
    if (due && text) add({ kind: "chat", author: this.name, text });
    const newMessage = this.board.unread(this.name).some((entry) => entry.author === "You");
    if ((due && text) || this.replied) state.owesReply = delegated || newMessage;
  }

  // Without this, an idle agent could wait forever for work that nobody is doing.
  private reportUnfinished({ state, add }: Draft, text: string) {
    if (state.questions.some((question) => question.from === this.name)) return;
    const tasks = state.tasks.filter((task) => !task.done && task.owner === this.name && task.from !== this.name);
    const questions = state.questions.filter((question) => question.to === this.name);
    if (!tasks.length && !questions.length) return;
    state.questions = state.questions.filter((question) => question.to !== this.name);
    const left = tasks.length
      ? `with task ${tasks.map((task) => task.id).join(" and ")} still open`
      : "without posting an answer";
    const wake = new Set([...tasks.map((task) => task.from), ...questions.map((question) => question.from)]);
    add({ kind: "notice", author: this.name, text: `ended its turn ${left}. ${text.slice(0, 1000)}`.trim() }, [...wake]);
  }

  private tools() {
    const others = agentNames.filter((name) => name !== this.name);
    // A checkpoint turn must not consume messages that need a turn of their own.
    const withUnread = (result: string) => {
      const unread = this.checkpointing === null ? this.takeUnread() : "";
      return unread ? `${result}\n\nNew messages:\n\n${unread}` : result;
    };
    return [
      defineTool({
        name: "create_task",
        description:
          "Add a piece of work to the board. Giving it to another agent wakes them, and you are told when it's done.",
        input: z.object({
          title: z.string().trim().min(1).max(200).describe("A few words for the task list."),
          agent: z.enum(agentNames).describe("Who does it. This can be you."),
          message: post.describe("What you'd say to them: what you need and anything they should know."),
          files: z.array(z.string().trim().min(1)).max(50).default([]).describe("Files or folders it will change."),
        }),
        run: async (input) => {
          const files = input.files.map((file) => relative(this.team.cwd, resolve(this.team.cwd, file)) || ".");
          const conflict = this.board.state.tasks.find(
            (task) =>
              !task.done &&
              task.owner !== input.agent &&
              task.files.some((theirs) => files.some((file) => overlaps(file, theirs))),
          );
          if (conflict) {
            return withUnread(
              `Not created. ${conflict.owner}'s open task ${conflict.id} covers ${conflict.files.join(", ")}.`,
            );
          }
          const id = this.board.change(({ state, add }) => {
            const id = state.tasks.length + 1;
            const task: Task = { id, title: input.title, owner: input.agent, from: this.name, files, done: false };
            state.tasks.push(task);
            const to = input.agent === this.name ? null : input.agent;
            add(
              { kind: "board", author: this.name, text: input.message, to, task: { id, done: false } },
              to ? [to] : [],
            );
            return id;
          });
          this.team.settle();
          return withUnread(`Created task ${id}.`);
        },
      }),
      defineTool({
        name: "complete_task",
        description: "Close a task and share the result. This wakes the agent who asked for it.",
        input: z.object({
          id: z.int().positive(),
          message: post.describe("What you'd tell them: how it went and anything they should know."),
        }),
        run: async ({ id, message }) => {
          const task = this.board.state.tasks.find((task) => task.id === id && !task.done);
          if (!task) return withUnread(`There is no open task ${id}.`);
          if (task.owner !== this.name && task.from !== this.name) {
            return withUnread(`Task ${id} belongs to ${task.owner}.`);
          }
          this.board.change(({ state, add }) => {
            state.tasks.find((task) => task.id === id)!.done = true;
            state.questions = state.questions.filter(
              (question) => question.to !== this.name || question.from !== task.from,
            );
            const to = task.from === this.name ? null : task.from;
            add(
              { kind: "board", author: this.name, text: message, to, task: { id, done: true } },
              to ? [to] : [],
            );
          });
          this.team.settle();
          return withUnread(`Closed task ${id}.`);
        },
      }),
      defineTool({
        name: "ask_agent",
        description: "Ask another agent something. This wakes them, and their answer wakes you.",
        input: z.object({ agent: z.enum(others as [AgentName, ...AgentName[]]), question: post }),
        run: async ({ agent, question }) => {
          this.board.change(({ state, add }) => {
            state.questions.push({ from: this.name, to: agent });
            add({ kind: "board", author: this.name, text: question, to: agent }, [agent]);
          });
          this.team.settle();
          return withUnread("Asked.");
        },
      }),
      defineTool({
        name: "post_message",
        description:
          "Post a finding or decision to the board. If another agent asked you something, your next post is the answer.",
        input: z.object({ text: post }),
        run: async ({ text }) => {
          this.board.change(({ state, add }) => {
            const asked = [
              ...new Set(state.questions.filter(({ to }) => to === this.name).map(({ from }) => from)),
            ];
            state.questions = state.questions.filter((question) => question.to !== this.name);
            const to = asked.length === 1 ? asked[0]! : null;
            add({ kind: "board", author: this.name, text, to }, asked);
          });
          this.team.settle();
          return withUnread("Posted.");
        },
      }),
      defineTool({
        name: "read_board",
        description:
          "Read the board, oldest first. Without after, it starts with the latest checkpoint, which sums up older messages.",
        input: z.object({
          after: z.int().nonnegative().optional().describe("Return messages after this number, including old ones."),
        }),
        run: async ({ after }) => {
          const page = this.board.read(this.name, after) || "No earlier messages.";
          return withUnread([page, this.team.openTasks(this.name)].filter(Boolean).join("\n\n"));
        },
      }),
      defineTool({
        name: "read_project",
        description:
          "Read what other threads working on this project, often in other worktrees, have asked, decided and found. Without after, it shows each thread's latest checkpoint and recent messages.",
        input: z.object({
          after: z.int().nonnegative().optional().describe("Return messages after this number, oldest first."),
        }),
        run: async ({ after }) => withUnread(readProject(this.team.store, this.team.id, after)),
      }),
      defineTool({
        name: "wait_for_message",
        description: "Pause until another agent needs you or stops working, for up to 50 seconds.",
        input: z.object({}),
        run: async () => {
          await this.wait();
          return withUnread(
            this.team.othersBusy(this) ? "Others are still working." : "Nobody else is working.",
          );
        },
      }),
      defineTool({
        name: "reply_to_user",
        description: "Send the user an answer or an update they need. Markdown is fine. Only the lead can do this.",
        input: z.object({ text: z.string().trim().min(1).max(20_000) }),
        run: async ({ text }) => {
          if (!this.leads) return withUnread(`${this.board.state.lead} leads and replies to the user.`);
          this.board.add("chat", this.name, text);
          this.replied = true;
          return withUnread("Sent.");
        },
      }),
    ];
  }

  private wait() {
    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => this.resume?.(), waitLimit);
      this.resume = () => {
        clearTimeout(timer);
        this.resume = undefined;
        if (this.state === "waiting") this.state = "working";
        resolve();
      };
      this.state = "waiting";
      this.team.settle();
    });
  }

  interrupt() {
    if (this.state === "idle" || this.state === "error") return;
    this.resume?.();
    if (this.state === "starting" || !this.session) return this.close();
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.close();
      this.team.settle();
    }, interruptLimit);
    this.session.interrupt().catch(() => this.close());
  }

  private fail(message: string) {
    this.close();
    this.error = message;
    this.state = "error";
    this.team.memberFailed(this.name, message);
  }

  reset() {
    if (this.state !== "error") return;
    this.error = undefined;
    this.state = "idle";
  }

  close() {
    clearTimeout(this.timer);
    this.controller?.abort();
    this.controller = undefined;
    void this.session?.close().catch(() => {});
    this.session = undefined;
    this.applied = "";
    if (this.sessionId !== undefined) {
      this.team.store.endSession(this.sessionId);
      this.board.sessions.delete(this.name);
      this.sessionId = undefined;
    }
    this.checkpointing = null;
    this.state = "idle";
    this.resume?.();
  }
}

// The agents working in one thread. It assigns the lead, tracks tasks and decides who to wake.
export class Team {
  readonly board: Board;
  readonly place: Place | null;
  private members: Member[];
  private closed = false;
  private idleTimer?: NodeJS.Timeout;

  constructor(
    readonly id: number,
    readonly cwd: string,
    readonly store: Store,
    providers: Providers,
    readonly changed: () => void,
  ) {
    this.board = new Board(id, store, changed);
    const { projectId, lane } = store.thread(id)!;
    this.place = projectId === null || lane === null ? null : { projectId, lane };
    this.members = agentNames.map((name) => new Member(name, providers[name], this, this.board));
  }

  othersBusy(member: Member) {
    return this.members.some((other) => other !== member && other.busy);
  }

  status(): AgentStatus[] {
    return this.members.map(({ name, state, error }) => ({ name, state, error }));
  }

  openTasks(reader?: AgentName) {
    const open = this.board.state.tasks.filter((task) => !task.done);
    if (!open.length) return "";
    const lines = open.map(({ id, title, owner, files }) => {
      const working = this.members.some((member) => member.name === owner && member.state !== "idle");
      const who = owner === reader ? "you" : working ? owner : `${owner}, not working now`;
      return `${id} (${who}) ${title}${files.length ? ` [${files.join(", ")}]` : ""}`;
    });
    return ["Open tasks:", ...lines].join("\n");
  }

  userMessage(text: string) {
    for (const member of this.members) member.reset();
    const entry = this.board.change(({ state, add }) => {
      // Leading costs more quota, so threads take turns.
      state.lead ??= agentNames[(this.id - 1) % agentNames.length]!;
      state.paused = false;
      state.owesReply = true;
      for (const name of agentNames) state.agents[name].turns = 0;
      return add({ kind: "chat", author: "You", text }, [state.lead]);
    });
    this.settle();
    return entry;
  }

  get running() {
    return this.members.some((member) => member.busy || member.state === "waiting");
  }

  configure({ lead, choices }: { lead?: AgentName; choices?: Choices }) {
    this.board.change(({ state, add }) => {
      if (choices) state.choices = { ...state.choices, ...choices };
      if (!lead || lead === state.lead) return;
      if (state.lead) state.agents[state.lead].wake = false;
      state.lead = lead;
      add({ kind: "notice", author: "You", text: `made ${lead} the lead` });
    });
  }

  memberFailed(name: AgentName, message: string) {
    const working = this.members.filter((member) => member.state !== "error").map((member) => member.name);
    this.board.change(({ state, add }) => {
      const led = state.lead === name;
      if (led) state.lead = working[0] ?? null;
      state.agents[name].wake = false;
      state.questions = state.questions.filter(({ from, to }) => from !== name && to !== name);
      if (state.lead) {
        for (const task of state.tasks) {
          if (task.done) continue;
          if (task.from === name) task.from = state.lead;
          if (task.owner === name) task.owner = task.from;
        }
      }
      const handover = led && state.lead ? ` ${state.lead} leads now.` : "";
      add({ kind: "notice", author: name, text: `stopped. ${message}${handover}` }, state.lead ? [state.lead] : []);
    });
    this.settle();
  }

  settle() {
    if (this.closed) return;
    if (!this.board.state.paused) for (const member of this.members) member.checkInbox();
    for (const member of this.members) if (!this.othersBusy(member)) member.releaseWait();
    if (!this.running) this.compact();
    const { running } = this;
    if (running !== this.board.state.running) {
      this.board.change(({ state }) => void (state.running = running));
    }
    clearTimeout(this.idleTimer);
    if (!running) {
      this.idleTimer = setTimeout(() => {
        for (const member of this.members) if (member.state === "idle") member.close();
      }, idleLimit);
      this.idleTimer.unref();
    }
  }

  private compact() {
    const lead = this.members.find((member) => member.leads && member.state === "idle");
    const through = this.board.checkpointDue();
    if (lead && through !== null && !this.board.state.paused) void lead.writeCheckpoint(through);
  }

  stop() {
    if (!this.running) return;
    this.board.change(({ state, add }) => {
      state.paused = true;
      add({ kind: "notice", author: "You", text: "stopped the agents" });
    });
    for (const member of this.members) member.interrupt();
    this.settle();
  }

  close() {
    this.closed = true;
    clearTimeout(this.idleTimer);
    for (const member of this.members) member.close();
  }
}
