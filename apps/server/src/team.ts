import { relative, resolve } from "node:path";
import { agentNames, type AgentName, type AgentStatus, type Choices, type Settings, type Task } from "@harness/contracts";
import { defineTool, SetupError, type AgentProvider, type AgentSession } from "@harness/providers";
import { z } from "zod";
import { Board, type Draft } from "./board.ts";
import { readGit } from "./git.ts";
import { instructionsFor } from "./instructions.ts";
import { laneName, readProject } from "./project.ts";
import type { Place, Store } from "./store.ts";
import { shorten, writeSummary } from "./summaries.ts";

export type Providers = Record<AgentName, AgentProvider>;
// How a team reaches other threads in its project.
export type Outside = {
  message(from: number, author: string, to: number, text: string): string;
  idle(threadId: number): void;
};

const startupLimit = 30_000;
const turnLimit = 30 * 60_000;
// Below the 60 seconds that MCP clients commonly allow for a tool call.
const waitLimit = 50_000;
const interruptLimit = 5_000;
const idleLimit = 10 * 60_000;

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
    const budget = this.board.state.settings.turnBudget;
    if (this.inbox.turns >= budget) {
      if (this.inbox.turns > budget) return;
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
      const solo = this.board.state.settings.mode === "solo";
      const role = this.leads
        ? solo
          ? "You lead this task and work on it alone: don't create tasks for or ask the other agents."
          : "You lead this task."
        : `${this.board.state.lead} leads this task.`;
      await this.send([recap, this.takeUnread(), role, this.team.openTasks(this.name)]);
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
        if (event.type === "step") {
          this.board.add("step", this.name, `${event.failed ? "Failed: " : ""}${event.text}`.slice(0, 600));
        }
        if (event.type === "usage") {
          const chosen = this.board.state.choices[this.name]?.model ?? null;
          for (const { model, tokens } of event.models) {
            this.team.store.addUsage(this.team.id, this.name, "turn", model ?? chosen, tokens);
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
    if (completed) {
      this.board.change((draft) => {
        if (draft.state.lead === this.name) this.answerUser(draft, text);
        this.reportUnfinished(draft, text);
      });
    }
    this.state = "idle";
    this.team.settle();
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
    const withUnread = (result: string) => {
      const unread = this.takeUnread();
      return unread ? `${result}\n\nNew messages:\n\n${unread}` : result;
    };
    const refusal = (agent: AgentName) => {
      if (agent === this.name) return null;
      if (this.board.state.settings.mode === "solo") return "This thread is set to solo, so the lead works alone.";
      const stopped = this.team.stopped(agent);
      return stopped === null ? null : `${agent} has stopped and can't take work: ${stopped}`;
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
          const refused = refusal(input.agent);
          if (refused) return withUnread(`Not created. ${refused}`);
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
          const claimed = this.team
            .laneClaims()
            .find(({ task }) => task.files.some((theirs) => files.some((file) => overlaps(file, theirs))));
          if (claimed) {
            return withUnread(
              `Not created. Thread ${claimed.threadId} in this worktree has open task ${claimed.task.id} (${claimed.task.owner}) covering ${claimed.task.files.join(", ")}. Ask them with message_thread first.`,
            );
          }
          const warning = await this.team.overlapWarning(files);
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
          return withUnread([`Created task ${id}.`, warning].filter(Boolean).join(" "));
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
          const refused = refusal(agent);
          if (refused) return withUnread(`Not asked. ${refused}`);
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
        name: "read_chat",
        description:
          "Read the whole conversation with the user, oldest first. Use it when a recap says messages were left out or shortened.",
        input: z.object({
          after: z.int().nonnegative().optional().describe("Return messages after this number."),
        }),
        run: async ({ after }) => withUnread(this.board.readChat(after) || "No messages."),
      }),
      defineTool({
        name: "message_thread",
        description:
          "Send a message to the lead of another thread in this project, often working in another worktree. It wakes them, and their reply comes back the same way. Find thread numbers with read_project.",
        input: z.object({ thread: z.int().positive(), text: post }),
        run: async ({ thread, text }) => withUnread(this.team.outside.message(this.team.id, this.name, thread, text)),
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
  private checkpointing = false;
  private stopSummaries = new AbortController();

  constructor(
    readonly id: number,
    readonly cwd: string,
    readonly store: Store,
    private providers: Providers,
    readonly changed: () => void,
    readonly outside: Outside,
  ) {
    this.board = new Board(id, store, changed);
    const { projectId, lane } = store.thread(id)!;
    this.place = projectId === null || lane === null ? null : { projectId, lane };
    this.members = agentNames.map((name) => new Member(name, providers[name], this, this.board));
  }

  stopped(name: AgentName) {
    const member = this.members.find((member) => member.name === name)!;
    return member.state === "error" ? (member.error ?? "It stopped.") : null;
  }

  // Open tasks of other threads working in the same worktree.
  laneClaims() {
    const place = this.place;
    if (!place) return [];
    return this.store
      .threads()
      .filter((thread) => thread.id !== this.id && thread.projectId === place.projectId && thread.lane === place.lane)
      .flatMap((thread) => thread.state.tasks.filter((task) => !task.done).map((task) => ({ threadId: thread.id, task })));
  }

  // Files that other worktrees have changed too, which will conflict when the branches meet.
  async overlapWarning(files: string[]) {
    const place = this.place;
    if (!place || !files.length) return "";
    const root = this.store.project(place.projectId)?.root;
    const git = root ? await readGit(root) : null;
    if (!root || !git) return "";
    const inLane = (file: string) => relative(place.lane, resolve(this.cwd, file));
    const mine = files.map(inLane);
    const hits = git.lanes.flatMap((lane) => {
      if (!lane.path || lane.path === place.lane) return [];
      const shared = lane.touched.filter((theirs) => mine.some((file) => overlaps(file, theirs)));
      return shared.length ? [`${laneName(root, lane.path)} (${lane.branch ?? "detached"}) also changed ${shared.slice(0, 5).join(", ")}`] : [];
    });
    return hits.length ? `Heads-up: ${hits.join("; ")}. Coordinate before you merge.` : "";
  }

  receive(from: number, author: string, text: string) {
    this.board.change(({ state, add }) => {
      const wake = state.lead && !state.paused ? [state.lead] : [];
      add({ kind: "board", author, text, fromThread: from }, wake);
    });
    this.settle();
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
      const wake = state.settings.wake === "everyone" && state.settings.mode === "team" ? [...agentNames] : [state.lead];
      return add({ kind: "chat", author: "You", text }, wake);
    });
    this.settle();
    return entry;
  }

  // Sends the user's last message to the lead again, after a stop or a failure.
  rerun() {
    const last = this.board.entries().findLast((entry) => entry.kind === "chat" && entry.author === "You");
    if (!last) return false;
    for (const member of this.members) member.reset();
    this.board.change(({ state, add }) => {
      state.lead ??= agentNames[(this.id - 1) % agentNames.length]!;
      state.paused = false;
      state.owesReply = true;
      for (const name of agentNames) state.agents[name].turns = 0;
      state.agents[state.lead].cursor = Math.min(state.agents[state.lead].cursor, last.id - 1);
      add({ kind: "notice", author: "You", text: "asked to run the last message again" }, [state.lead]);
    });
    this.settle();
    return true;
  }

  get running() {
    return this.members.some((member) => member.busy || member.state === "waiting");
  }

  configure({ lead, choices, settings }: { lead?: AgentName; choices?: Choices; settings?: Partial<Settings> }) {
    this.board.change(({ state, add }) => {
      if (choices) state.choices = { ...state.choices, ...choices };
      if (settings) state.settings = { ...state.settings, ...settings };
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
    if (!running) this.outside.idle(this.id);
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
    if (!lead || through === null || this.board.state.paused || this.checkpointing) return;
    void this.writeCheckpoint(lead.name, through);
  }

  private async writeCheckpoint(name: AgentName, through: number) {
    this.checkpointing = true;
    this.board.change(({ state }) => void (state.compactedThrough = through));
    const chosen = this.board.state.choices[name];
    const read = defineTool({
      name: "read_board",
      description: "Read the board, oldest first. Without after, it starts with the latest checkpoint.",
      input: z.object({ after: z.int().nonnegative().optional() }),
      run: async ({ after }) => this.board.read(name, after) || "No earlier messages.",
    });
    const chat = defineTool({
      name: "read_chat",
      description: "Read the conversation with the user, oldest first.",
      input: z.object({ after: z.int().nonnegative().optional() }),
      run: async ({ after }) => this.board.readChat(after) || "No messages.",
    });
    try {
      const text = await writeSummary({
        provider: this.providers[name],
        cwd: this.cwd,
        prompt: this.board.checkpointPrompt(through),
        tools: [read, chat],
        choice: chosen,
        signal: this.stopSummaries.signal,
        onUsage: (models) => {
          for (const { model, tokens } of models) {
            this.store.addUsage(this.id, name, "checkpoint", model ?? chosen?.model ?? null, tokens);
          }
        },
      });
      if (text && !this.closed) {
        this.board.change(({ state, add }) => {
          const entry = add({ kind: "checkpoint", author: name, text: shorten(text) });
          state.checkpoint = { entryId: entry.id, through };
        });
      }
    } finally {
      this.checkpointing = false;
    }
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
    this.stopSummaries.abort();
    clearTimeout(this.idleTimer);
    for (const member of this.members) member.close();
  }
}
