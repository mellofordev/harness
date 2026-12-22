import { agentNames, type AgentName, type AgentStatus, type Entry } from "@harness/contracts";
import { defineTool, type AgentProvider, type AgentSession } from "@harness/providers";
import { z } from "zod";
import { instructionsFor, noUpdate } from "./instructions.ts";
import type { Store } from "./store.ts";

export type Providers = Record<AgentName, AgentProvider>;

const startupLimit = 30_000;
const turnLimit = 30 * 60_000;
const waitLimit = 100_000;
const interruptLimit = 5_000;
const idleLimit = 10 * 60_000;
export const turnsPerMessage = 12;

const format = ({ id, kind, author, text }: Entry) =>
  kind === "notice" ? `[#${id}] ${author} ${text}` : `[#${id} ${author}]\n${text}`;

class Member {
  state: AgentStatus["state"] = "idle";
  error?: string;
  turns = 0;
  private session?: AgentSession;
  private controller?: AbortController;
  private timer?: NodeJS.Timeout;
  private resume?: () => void;
  private canClaim = false;

  constructor(
    readonly name: AgentName,
    private provider: AgentProvider,
    private team: Team,
    private cursor: number,
  ) {}

  get busy() {
    return this.state === "starting" || this.state === "working";
  }

  get leads() {
    return this.team.lead === this.name;
  }

  private unread() {
    return this.team
      .entries(this.cursor)
      .filter((entry) => entry.author !== this.name && entry.kind !== "step");
  }

  private seen(after = 0) {
    const unread = new Set(this.unread().map((entry) => entry.id));
    return this.team.entries(after).filter((entry) => !unread.has(entry.id));
  }

  private hasReasonToWake() {
    return this.unread().some(
      (entry) => this.team.wakes(entry) && (entry.kind !== "chat" || !this.team.lead || this.leads),
    );
  }

  private takeUnread() {
    const unread = this.unread();
    this.cursor = unread.at(-1)?.id ?? this.cursor;
    return unread.map(format).join("\n\n");
  }

  checkInbox() {
    if (this.state === "waiting" && this.hasReasonToWake()) this.resume?.();
    if (this.state !== "idle" || !this.hasReasonToWake()) return;
    if (this.turns >= turnsPerMessage) {
      if (this.turns++ === turnsPerMessage) {
        this.team.add("notice", this.name, "reached the turn limit. Send a message to continue.");
      }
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
        this.state = "starting";
        this.timer = setTimeout(
          () => this.fail("Startup timed out. Check the CLI and your login."),
          startupLimit,
        );
        recap = this.recap();
        const session = await this.provider.open({
          cwd: this.team.cwd,
          instructions: instructionsFor(this.name),
          tools: this.tools(),
          signal,
        });
        if (signal.aborted) return void session.close();
        this.session = session;
        clearTimeout(this.timer);
        void this.listen(session, signal);
        // Another agent may have claimed the task while this one was starting.
        if (!this.hasReasonToWake()) {
          this.state = "idle";
          return this.team.settle();
        }
      }
      this.state = "working";
      this.turns++;
      this.timer = setTimeout(() => this.fail("The turn took longer than 30 minutes."), turnLimit);
      this.canClaim = !this.team.lead;
      const role = this.leads
        ? "You lead this task."
        : this.team.lead
          ? `${this.team.lead} leads this task.`
          : "Nobody has picked this up. Call claim_task first.";
      await this.session.send([recap, this.takeUnread(), role].filter(Boolean).join("\n\n"));
    } catch (cause) {
      if (signal.aborted) return;
      const detail = cause instanceof Error ? cause.message : "";
      console.error(`${this.name}:`, cause);
      this.fail(
        /^(Sign in with|Install (claude|codex) |Codex (rejected|could not))/.test(detail)
          ? detail
          : "Could not start a turn. Check the CLI and your subscription login.",
      );
    }
  }

  private async listen(session: AgentSession, signal: AbortSignal) {
    try {
      for await (const event of session.events) {
        if (signal.aborted) return;
        if (event.type === "error") return this.fail(event.message);
        if (event.type === "step") this.team.add("step", this.name, event.text.slice(0, 600));
        if (event.type === "turn.ended" && this.state !== "idle") {
          this.endTurn(event.outcome === "completed" ? event.text.trim() : "");
        }
      }
      if (!signal.aborted) this.fail("The session closed unexpectedly.");
    } catch (cause) {
      if (signal.aborted) return;
      console.error(`${this.name}:`, cause);
      this.fail("The session stopped unexpectedly. Check the CLI and your login.");
    }
  }

  private endTurn(text: string) {
    clearTimeout(this.timer);
    this.resume?.();
    this.state = "idle";
    if (text && !text.startsWith(noUpdate)) {
      if (this.canClaim) this.team.claim(this.name);
      if (this.leads) this.team.add("chat", this.name, text);
    }
    this.team.settle();
  }

  private recap() {
    const seen = this.seen();
    const chat = seen.filter((entry) => entry.kind === "chat").slice(-10);
    if (!chat.length) return "";
    const posts = seen.filter((entry) => entry.kind === "board").length;
    return [
      "You are rejoining this thread in a new session. The conversation with the user so far:",
      ...chat.map((entry) => format({ ...entry, text: entry.text.slice(0, 2000) })),
      `The board has ${posts} earlier posts. Use read_board if you need them.`,
      "New messages:",
    ].join("\n\n");
  }

  private tools() {
    const withUnread = (result: string) => {
      const unread = this.takeUnread();
      return unread ? `${result}\n\nNew messages:\n\n${unread}` : result;
    };
    return [
      defineTool({
        name: "claim_task",
        description: "Pick up the user's task and lead it. The first agent to call this wins.",
        input: z.object({}),
        run: async () => {
          const lead = this.team.claim(this.name);
          return withUnread(
            lead === this.name
              ? "You lead this task."
              : `${lead} already leads. End your turn unless you were asked for something.`,
          );
        },
      }),
      defineTool({
        name: "post_message",
        description: "Post to the message board that you share with the other agent.",
        input: z.object({
          text: z.string().trim().min(1).max(4000),
          notify: z.boolean().describe("Wake the other agent. Use for requests, answers and results."),
        }),
        run: async ({ text, notify }) => {
          this.team.add("board", this.name, text, notify);
          this.team.settle();
          return withUnread("Posted.");
        },
      }),
      defineTool({
        name: "read_board",
        description: "Read message board posts, oldest first, 50 at a time.",
        input: z.object({
          after: z.int().nonnegative().default(0).describe("Return posts after this message number."),
        }),
        run: async ({ after }) => {
          const posts = this.seen(after)
            .filter((entry) => entry.kind === "board")
            .slice(0, 50);
          return withUnread(posts.map(format).join("\n\n") || "No earlier posts.");
        },
      }),
      defineTool({
        name: "wait_for_message",
        description: "Pause until the other agent notifies you or goes idle, for up to 100 seconds.",
        input: z.object({}),
        run: async () => {
          await this.wait();
          return withUnread(
            this.team.othersBusy(this) ? "Others are still working." : "Nobody else is working.",
          );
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
    this.state = "error";
    this.error = message;
    this.team.memberFailed(this, message);
  }

  reset() {
    this.turns = 0;
    if (this.state !== "error") return;
    this.state = "idle";
    this.error = undefined;
  }

  close() {
    clearTimeout(this.timer);
    this.controller?.abort();
    this.controller = undefined;
    void this.session?.close().catch(() => {});
    this.session = undefined;
    this.state = "idle";
    this.resume?.();
  }
}

// The agents working in one thread. It delivers messages and never decides who does what.
export class Team {
  private members: Member[];
  private waking = new Set<number>();
  private paused = false;
  private closed = false;
  private idleTimer?: NodeJS.Timeout;

  constructor(
    readonly id: number,
    readonly cwd: string,
    private store: Store,
    providers: Providers,
  ) {
    const cursor = store.entries(id).at(-1)?.id ?? 0;
    this.members = agentNames.map((name) => new Member(name, providers[name], this, cursor));
  }

  get lead() {
    return this.store.thread(this.id)?.lead ?? null;
  }

  entries(after: number) {
    return this.store.entries(this.id, after);
  }

  wakes(entry: Entry) {
    return this.waking.has(entry.id);
  }

  othersBusy(member: Member) {
    return this.members.some((other) => other !== member && other.busy);
  }

  status(): AgentStatus[] {
    return this.members.map(({ name, state, error }) => ({ name, state, error }));
  }

  add(kind: Entry["kind"], author: string, text: string, wake = false) {
    const entry = this.store.add(this.id, { kind, author, text });
    if (wake) this.waking.add(entry.id);
    return entry;
  }

  claim(name: AgentName) {
    if (!this.lead) {
      this.store.setLead(this.id, name);
      this.add("notice", name, "picked up the task");
    }
    return this.lead;
  }

  userMessage(text: string) {
    this.paused = false;
    for (const member of this.members) member.reset();
    const entry = this.add("chat", "You", text, true);
    this.settle();
    return entry;
  }

  memberFailed(member: Member, message: string) {
    const wasLead = member.leads;
    if (wasLead) this.store.setLead(this.id, null);
    // Without this wake-up, an idle lead could wait forever for the failed agent's reply.
    const leadIsIdle = this.members.some((other) => other.leads && !other.busy);
    this.add("notice", member.name, `stopped. ${message}`, wasLead || leadIsIdle);
    this.settle();
  }

  settle() {
    if (this.closed) return;
    if (!this.paused) for (const member of this.members) member.checkInbox();
    for (const member of this.members) if (!this.othersBusy(member)) member.releaseWait();
    const running = this.members.some((member) => member.busy || member.state === "waiting");
    this.store.setRunning(this.id, running);
    clearTimeout(this.idleTimer);
    if (!running) {
      this.idleTimer = setTimeout(() => {
        for (const member of this.members) if (member.state === "idle") member.close();
      }, idleLimit);
      this.idleTimer.unref();
    }
  }

  stop() {
    if (!this.members.some((member) => member.busy || member.state === "waiting")) return;
    this.paused = true;
    this.add("notice", "You", "stopped the agents");
    for (const member of this.members) member.interrupt();
    this.settle();
  }

  close() {
    this.closed = true;
    clearTimeout(this.idleTimer);
    for (const member of this.members) member.close();
  }
}
