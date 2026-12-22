import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PassThrough } from "node:stream";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { defaultSettings, type AgentName, type Change, type ProjectView } from "@harness/contracts";
import { SetupError, type AgentChoice, type AgentEvent, type AgentProvider, type AgentTool } from "@harness/providers";
import { createRouterClient } from "@orpc/server";
import { readLimit } from "../src/board.ts";
import { createHarness, heartbeat } from "../src/harness.ts";
import { openStore } from "../src/store.ts";
import { shorten } from "../src/summaries.ts";

const settle = async () => {
  for (let i = 0; i < 5; i++) await setImmediate();
};

// Each open session pushes its stream and tools, and closing one goes back to the session before it.
function fakeAgent() {
  const sessions: { stream: PassThrough; tools: AgentTool[] }[] = [];
  let events = new PassThrough({ objectMode: true });
  let tools: AgentTool[] = [];
  const top = () => {
    const last = sessions.at(-1);
    if (last) ({ stream: events, tools } = last);
  };
  const agent = {
    received: [] as string[],
    choices: [] as AgentChoice[],
    choiceFailure: undefined as Error | undefined,
    opened: 0,
    cwd: "",
    failure: undefined as Error | undefined,
    ready: Promise.resolve(),
    emit(event: AgentEvent) {
      events.write(event);
      return settle();
    },
    say: (text: string) => agent.emit({ type: "turn.ended", outcome: "completed", text }),
    call(name: string, input: object = {}) {
      const tool = tools.find((tool) => tool.name === name);
      if (!tool) throw new Error(`${name} isn't one of ${tools.map((tool) => tool.name).join(", ")}`);
      return tool.run(tool.input.parse(input));
    },
  };
  const provider: AgentProvider = {
    async options() {
      if (agent.failure) throw agent.failure;
      const models = [{ value: "big", name: "Big" }];
      return { model: "big", models, effort: "high", efforts: [{ value: "high", name: "High" }] };
    },
    async open(options) {
      agent.opened++;
      agent.cwd = options.cwd;
      await agent.ready;
      if (agent.failure) throw agent.failure;
      const stream = new PassThrough({ objectMode: true });
      const session = { stream, tools: options.tools };
      sessions.push(session);
      top();
      return {
        events: stream,
        async choose(choice) {
          if (agent.choiceFailure) throw agent.choiceFailure;
          agent.choices.push(choice);
        },
        async send(text) {
          agent.received.push(text);
        },
        async interrupt() {
          stream.write({ type: "turn.ended", outcome: "interrupted", text: "" });
        },
        async close() {
          stream.end();
          const index = sessions.indexOf(session);
          if (index !== -1) sessions.splice(index, 1);
          top();
        },
      };
    },
  };
  return { agent, provider };
}

function setup(t: TestContext, path = ":memory:") {
  const directory = mkdtempSync(join(tmpdir(), "harness-"));
  const store = openStore(path === ":memory:" ? path : join(directory, path));
  const claude = fakeAgent();
  const codex = fakeAgent();
  const providers: Record<AgentName, AgentProvider> = {
    "Claude Code": claude.provider,
    Codex: codex.provider,
  };
  const harness = createHarness(store, providers, directory);
  t.after(() => {
    harness.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const client = createRouterClient(harness.router);
  return {
    client,
    store,
    providers,
    directory,
    claude: claude.agent,
    codex: codex.agent,
    async thread() {
      return (await client.threads())[0]!;
    },
    async log(threadId = 1) {
      return (await client.entries({ threadId })).map(({ kind, author, text }) => `${kind} ${author}: ${text}`);
    },
  };
}

test("the harness wakes one lead, and threads take turns", async (t) => {
  const { client, claude, codex } = setup(t);
  const first = await client.create({ text: "Build a parser\nwith tests" });
  await settle();
  assert.deepEqual([first.title, first.lead], ["Build a parser", "Claude Code"]);
  assert.match(claude.received[0]!, /#1 User: Build a parser[\s\S]*You lead this task/);
  assert.equal(codex.opened, 0);

  assert.equal((await client.create({ text: "Another" })).lead, "Codex");
});

test("agents hand over tasks and only the lead's replies reach the user", async (t) => {
  const { client, claude, codex, log, thread } = setup(t);
  await client.create({ text: "Build it" });
  await settle();
  await claude.call("post_message", { text: "Using ES modules" });
  await settle();
  assert.equal(codex.opened, 0);

  await claude.call("create_task", { title: "Write tests", message: "Could you cover errors?", agent: "Codex", files: ["test/"] });
  await settle();
  assert.match(
    codex.received[0]!,
    /Using ES modules[\s\S]*#3 Claude Code to Codex, task 1: Could you cover errors\?[\s\S]*Claude Code leads[\s\S]*1 \(you\) Write tests \[test\]/,
  );
  assert.match(await codex.call("reply_to_user", { text: "Hi" }), /Claude Code leads and replies/);

  const reply = claude.call("wait_for_message");
  await settle();
  assert.equal((await thread()).agents[0]!.state, "waiting");
  await codex.emit({ type: "step", text: "Edited test.ts" });
  await codex.call("complete_task", { id: 1, message: "12 tests pass" });
  assert.match(await reply, /Codex to Claude Code, finished task 1: 12 tests pass/);
  await codex.say("Done.");
  await claude.call("reply_to_user", { text: "Built and tested." });
  await claude.say("Replied.");

  assert.equal((await thread()).tasks[0]!.done, true);
  assert.deepEqual(await log(), [
    "chat You: Build it",
    "board Claude Code: Using ES modules",
    "board Claude Code: Could you cover errors?",
    "step Codex: Edited test.ts",
    "board Codex: 12 tests pass",
    "chat Claude Code: Built and tested.",
  ]);
});

test("a final message stands in for a missing reply, but not for updates in between", async (t) => {
  const { client, claude, codex, log } = setup(t);
  await client.create({ text: "Build it" });
  await settle();
  await claude.call("create_task", { title: "Review", message: "Review, please", agent: "Codex" });
  await claude.call("create_task", { title: "Docs", message: "Docs, please", agent: "Codex" });
  await claude.say("I asked for a review.");
  await codex.call("complete_task", { id: 1, message: "Looks good" });
  await settle();
  await claude.say("Still waiting for the docs.");
  await codex.call("complete_task", { id: 2, message: "Written" });
  await settle();
  await claude.say("All done.");
  await codex.say("");
  assert.deepEqual(
    (await log()).filter((line) => line.startsWith("chat Claude")),
    ["chat Claude Code: I asked for a review.", "chat Claude Code: All done."],
  );
  assert.equal(claude.received.length, 3);
});

test("a message that arrives while the lead finishes still gets an answer", async (t) => {
  const { client, claude, log } = setup(t);
  await client.create({ text: "One" });
  await settle();
  await claude.call("reply_to_user", { text: "First" });
  await client.send({ threadId: 1, text: "Two" });
  await claude.say("");
  await settle();
  assert.match(claude.received[1]!, /User: Two/);
  await claude.say("Second");
  assert.equal((await log()).at(-1), "chat Claude Code: Second");
});

test("the next post answers a question and wakes whoever asked", async (t) => {
  const { client, claude, codex } = setup(t);
  await client.create({ text: "Build it" });
  await settle();
  await claude.call("ask_agent", { agent: "Codex", question: "Which port?" });
  await claude.say("");
  await settle();
  assert.match(codex.received[0]!, /Claude Code to Codex: Which port\?/);
  await codex.call("post_message", { text: "4317" });
  await settle();
  assert.match(claude.received[1]!, /Codex to Claude Code: 4317/);
  await codex.call("post_message", { text: "Also, it is configurable" });
  await claude.say("");
  assert.equal(claude.received.length, 2);
});

test("the lead is told when an agent stops without finishing", async (t) => {
  const { client, claude, codex, log } = setup(t);
  await client.create({ text: "Build it" });
  await settle();
  await claude.call("create_task", { title: "Review", message: "Review, please", agent: "Codex" });
  await claude.say("");
  await codex.say("I ran out of ideas.");
  assert.equal((await log()).at(-1), "notice Codex: ended its turn with task 1 still open. I ran out of ideas.");
  assert.match(claude.received[1]!, /still open[\s\S]*1 \(Codex, not working now\) Review/);
});

test("two agents can't own the same files, and only those involved can close a task", async (t) => {
  const { client, claude, codex, thread } = setup(t);
  const { folder } = await client.create({ text: "Build it" });
  await settle();
  await claude.call("create_task", { title: "API", message: "API, please", agent: "Codex", files: ["src/api"] });
  for (const file of ["src/api/users.ts", "src", `${folder}/src/api/`]) {
    const answer = await claude.call("create_task", { title: "Mine", message: "Mine, please", agent: "Claude Code", files: [file] });
    assert.match(answer, /Not created\. Codex's open task 1 covers src\/api/);
  }
  assert.match(await claude.call("create_task", { title: "UI", message: "UI, please", agent: "Claude Code", files: ["src/app"] }), /Created task 2/);
  await settle();
  assert.match(await codex.call("complete_task", { id: 2, message: "Done" }), /belongs to Claude Code/);
  assert.match(await codex.call("complete_task", { id: 9, message: "Done" }), /no open task 9/);
  await codex.call("complete_task", { id: 1, message: "Done" });
  assert.match(await claude.call("create_task", { title: "Mine", message: "Mine, please", agent: "Claude Code", files: ["src/api"] }), /Created task 3/);
  assert.equal((await thread()).tasks.length, 3);
});

test("waiting returns at once when nobody else is working", async (t) => {
  const { client, claude } = setup(t);
  await client.create({ text: "Build it" });
  await settle();
  assert.match(await claude.call("wait_for_message"), /Nobody else is working/);
});

test("follow-ups go to the lead in the same session", async (t) => {
  const { client, claude, codex, log } = setup(t);
  await client.create({ text: "One" });
  await settle();
  await claude.say("First answer");
  await client.send({ threadId: 1, text: "Two" });
  await settle();
  assert.match(claude.received[1]!, /Two/);
  assert.deepEqual([claude.opened, codex.opened], [1, 0]);
  await claude.say("Second answer");
  assert.equal((await log()).at(-1), "chat Claude Code: Second answer");
});

test("another agent takes over the lead and its tasks when the lead fails", async (t) => {
  const { client, claude, codex, log, thread } = setup(t);
  await client.create({ text: "Build it" });
  await settle();
  await claude.call("create_task", { title: "Parser", message: "Parser, please", agent: "Claude Code" });
  await claude.emit({ type: "error", message: "Claude Code failed." });
  const { lead, tasks } = await thread();
  assert.deepEqual([lead, tasks[0]!.owner, tasks[0]!.from], ["Codex", "Codex", "Codex"]);
  assert.match(codex.received[0]!, /Build it[\s\S]*Claude Code stopped\. Claude Code failed\. Codex leads now\.[\s\S]*You lead[\s\S]*1 \(you\) Parser/);
  await codex.say("Finished it.");
  assert.equal((await log()).at(-1), "chat Codex: Finished it.");
});

test("a failed start hides diagnostics and moves the task on", async (t) => {
  const { client, claude, codex, thread, log } = setup(t);
  t.mock.method(console, "error", () => {});
  claude.failure = new Error("private diagnostic");
  await client.create({ text: "hello" });
  await settle();
  assert.deepEqual(
    (await thread()).agents.map((agent) => agent.state),
    ["error", "working"],
  );
  assert(!JSON.stringify([await thread(), await log()]).includes("private diagnostic"));
  await codex.say("Hi");
  assert.equal((await log()).at(-1), "chat Codex: Hi");
});

test("a thread recovers on the next message after every agent failed", async (t) => {
  const { client, claude, codex, thread } = setup(t);
  t.mock.method(console, "error", () => {});
  claude.failure = codex.failure = new Error("offline");
  await client.create({ text: "hello" });
  await settle();
  assert.equal((await thread()).lead, null);
  claude.failure = undefined;
  await client.send({ threadId: 1, text: "again" });
  await settle();
  assert.match(claude.received[0]!, /hello[\s\S]*again/);
});

test("stop interrupts everyone and nothing restarts until the user writes again", async (t) => {
  const { client, claude, codex, thread } = setup(t);
  await client.create({ text: "Build it" });
  await settle();
  await claude.call("create_task", { title: "Review", message: "Review, please", agent: "Codex" });
  await settle();
  await client.stop({ threadId: 1 });
  await settle();
  assert.deepEqual(
    (await thread()).agents.map((agent) => agent.state),
    ["idle", "idle"],
  );
  assert.deepEqual([claude.received.length, codex.received.length], [1, 1]);
  await client.send({ threadId: 1, text: "Go on" });
  await settle();
  assert.match(claude.received[1]!, /User stopped the agents[\s\S]*Go on[\s\S]*1 \(Codex, not working now\) Review/);
  assert.deepEqual([claude.opened, codex.received.length], [1, 1]);
});

test("agents can't keep waking each other forever", async (t) => {
  const { client, claude, codex, log } = setup(t);
  await client.create({ text: "Chat" });
  await settle();
  for (let i = 0; i < defaultSettings.turnBudget * 2; i++) {
    await claude.call("ask_agent", { agent: "Codex", question: "ping" });
    await settle();
    await codex.say("");
  }
  assert.equal(codex.received.length, defaultSettings.turnBudget);
  assert.equal((await log()).filter((line) => line.includes("turn limit")).length, 1);
});

test("a restart keeps tasks and history, and waits for the user", async (t) => {
  const { client, claude, codex, store, providers, directory } = setup(t, "board.sqlite");
  await client.create({ text: "Remember the number 7" });
  await settle();
  await claude.call("create_task", { title: "Review", message: "Review, please", agent: "Codex" });
  await claude.say("Noted.");
  assert.equal(store.thread(1)!.state.running, true);

  const restarted = createHarness(store, providers, directory);
  const next = createRouterClient(restarted.router);
  assert.match((await next.entries({ threadId: 1 })).at(-1)!.text, /restarted while agents were working/);
  await settle();
  assert.equal(claude.received.length, 1);
  await next.send({ threadId: 1, text: "Which number?" });
  await settle();
  assert.match(
    claude.received.at(-1)!,
    /rejoining[\s\S]*number 7[\s\S]*Noted\.[\s\S]*Which number\?[\s\S]*1 \(Codex, not working now\) Review/,
  );
  assert.equal(codex.received.length, 1);  restarted.close();
});

test("a database from before live state still opens", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "harness-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "old.sqlite");
  const old = new DatabaseSync(path);
  old.exec(`CREATE TABLE threads (id INTEGER PRIMARY KEY, title TEXT NOT NULL, lead TEXT, folder TEXT NOT NULL,
    running INTEGER NOT NULL DEFAULT 0, updatedAt TEXT NOT NULL);
    CREATE TABLE entries (id INTEGER PRIMARY KEY, threadId INTEGER NOT NULL, kind TEXT NOT NULL, author TEXT NOT NULL,
    text TEXT NOT NULL, createdAt TEXT NOT NULL);
    INSERT INTO threads (title, folder, updatedAt) VALUES ('Old', '/tmp', '2026-01-01T00:00:00.000Z');
    INSERT INTO entries (threadId, kind, author, text, createdAt) VALUES (1, 'board', 'Codex', 'hi', '2026-01-01')`);
  old.close();
  const store = openStore(path);
  assert.deepEqual([store.thread(1)!.title, store.thread(1)!.state.lead], ["Old", null]);
  assert.deepEqual([store.entries(1)[0]!.text, store.entries(1)[0]!.to, store.entries(1)[0]!.task], ["hi", null, null]);
  assert.equal(store.createThread("New", "/tmp").id, 2);
  store.close();
});

test("a failed save changes nothing that agents or the user can see", async (t) => {
  const { client, claude, store, log, thread } = setup(t);
  await client.create({ text: "Build it" });
  await settle();
  const before = [await log(), (await thread()).tasks];
  const commit = t.mock.method(store, "commit", () => {
    throw new Error("disk full");
  });
  await assert.rejects(claude.call("create_task", { title: "Review", message: "Review, please", agent: "Codex" }), /disk full/);
  commit.mock.restore();
  assert.deepEqual([await log(), (await thread()).tasks], before);
});

const longPosts = async (agent: ReturnType<typeof fakeAgent>["agent"], count: number, start = 0) => {
  for (let i = start; i < start + count; i++) {
    await agent.call("post_message", { text: `finding ${i} ${"x".repeat(3900)}` });
  }
};

test("read_board returns long boards in pages", async (t) => {
  const { client, claude } = setup(t);
  await client.create({ text: "Build it" });
  await settle();
  await longPosts(claude, 6);
  const page = await claude.call("read_board");
  assert(page.length < readLimit + 1000);
  const after = Number(page.match(/Call read_board with after (\d+)/)![1]);
  const rest = await claude.call("read_board", { after });
  const found = [...(page + rest).matchAll(/finding (\d)/g)].map((match) => match[1]);
  assert.deepEqual(found, ["0", "1", "2", "3", "4", "5"]);
  assert.doesNotMatch(rest, /More posts follow/);
});

test("an agent that was away gets recent messages and a pointer to older ones", async (t) => {
  const { client, claude, codex } = setup(t);
  await client.create({ text: "Build it" });
  await settle();
  await longPosts(claude, 8);
  await claude.call("create_task", { title: "Review", message: "Review, please", agent: "Codex" });
  await settle();
  assert.match(codex.received[0]!, /older messages aren't shown[\s\S]*Build it[\s\S]*finding 7[\s\S]*to Codex, task 1: Review, please/);
  assert.doesNotMatch(codex.received[0]!, /finding 0/);
  assert(codex.received[0]!.length < readLimit + 1000);
});

test("a long board gets a checkpoint once everyone is done, and the originals stay", async (t) => {
  const { client, claude, codex, log, thread } = setup(t);
  await client.create({ text: "Build it" });
  await settle();
  await longPosts(claude, 19);
  await claude.say("Built.");
  assert.match(claude.received[1]!, /Write a checkpoint that stands in for messages up to #10/);

  await client.send({ threadId: 1, text: "Now add docs" });
  assert.doesNotMatch(await claude.call("read_board"), /Now add docs/);
  await claude.say("We chose ES modules (#4).");
  assert.equal((await log()).filter((line) => line.startsWith("chat Claude")).length, 1);
  assert.equal((await log()).filter((line) => line.startsWith("checkpoint")).length, 1);
  await settle();
  assert.match(claude.received[2]!, /Now add docs/);

  const board = await claude.call("read_board");
  assert.match(board, /^Checkpoint of messages up to #10:\nWe chose ES modules \(#4\)\.\n\n#11 /);
  assert.match(await claude.call("read_board", { after: 0 }), /finding 0 /);
  await claude.say("Docs added.");
  assert.equal(claude.received.length, 3);
  assert.equal((await thread()).agents[0]!.state, "idle");

  await client.send({ threadId: 1, text: "Get a review" });
  await settle();
  await claude.call("create_task", { title: "Review", message: "Review, please", agent: "Codex" });
  await settle();
  assert.match(await codex.call("read_board"), /We chose ES modules/);
  const handoff = await client.handoff({ threadId: 1 });
  assert.match(handoff, /Task: Build it\nFolder: [\s\S]*We chose ES modules[\s\S]*1 \(Codex\) Review[\s\S]*User: Now add docs/);
});

test("a failed checkpoint isn't retried until the board grows again", async (t) => {
  const { client, claude } = setup(t);
  await client.create({ text: "Build it" });
  await settle();
  await longPosts(claude, 19);
  await claude.say("Built.");
  await claude.say("");
  await settle();
  assert.equal(claude.received.length, 2);
  assert.doesNotMatch(await claude.call("read_board"), /Checkpoint/);
});

test("the user can choose the lead, and change it while nobody is working", async (t) => {
  const { client, claude, codex, log, thread } = setup(t);
  assert.equal((await client.create({ text: "Build it", lead: "Codex" })).lead, "Codex");
  await settle();
  assert.deepEqual([codex.received.length, claude.opened], [1, 0]);
  await assert.rejects(client.configure({ threadId: 1, lead: "Claude Code" }), /Stop the agents/);
  await codex.say("Built.");
  await client.configure({ threadId: 1, lead: "Claude Code" });
  assert.equal((await log()).at(-1), "notice You: made Claude Code the lead");
  assert.equal(claude.opened, 0);
  await client.send({ threadId: 1, text: "Now add docs" });
  await settle();
  assert.match(claude.received[0]!, /Now add docs[\s\S]*You lead this task/);
  assert.equal(codex.received.length, 1);
  assert.equal((await thread()).lead, "Claude Code");
});

test("token usage is recorded for each agent, model and kind of turn", async (t) => {
  const { client, claude } = setup(t);
  const tokens = { input: 3, output: 5, cacheRead: 10, cacheWrite: 0, reasoning: 2 };
  await client.create({ text: "Build it", choices: { "Claude Code": { model: "big", effort: null } } });
  await settle();
  await claude.emit({ type: "usage", models: [{ model: null, tokens }] });
  await claude.emit({ type: "usage", models: [{ model: null, tokens }, { model: "small", tokens }] });
  await longPosts(claude, 19);
  await claude.say("Built.");
  await claude.emit({ type: "usage", models: [{ model: "big", tokens }] });
  await claude.say("Checkpoint.");

  const row = { agent: "Claude Code", ...tokens };
  assert.deepEqual(await client.usage({ threadId: 1 }), [
    { ...row, model: "big", purpose: "turn", requests: 2, input: 6, output: 10, cacheRead: 20, reasoning: 4 },
    { ...row, model: "small", purpose: "turn", requests: 1 },
    { ...row, model: "big", purpose: "checkpoint", requests: 1 },
  ]);
  await assert.rejects(client.usage({ threadId: 9 }), /Thread not found/);
});

test("model choices apply from the agent's next turn", async (t) => {
  const { client, claude, codex, thread } = setup(t);
  const first = { model: "big", effort: "high" };
  const second = { model: "small", effort: null };
  await client.create({ text: "Build it", choices: { "Claude Code": first } });
  await settle();
  await client.configure({ threadId: 1, choices: { "Claude Code": second, Codex: first } });
  assert.deepEqual(claude.choices, [first]);
  assert.deepEqual((await thread()).choices, { "Claude Code": second, Codex: first });
  await claude.say("Built.");
  for (const text of ["More", "And more"]) {
    await client.send({ threadId: 1, text });
    await settle();
    await claude.say("Done.");
  }
  assert.deepEqual(claude.choices, [first, second]);
  assert.deepEqual([claude.opened, codex.opened], [1, 0]);
});

test("a model that can't be used is explained and another agent takes over", async (t) => {
  const { client, claude, codex, log } = setup(t);
  t.mock.method(console, "error", () => {});
  claude.choiceFailure = new SetupError("Claude Code can't use Huge.");
  await client.create({ text: "Build it", choices: { "Claude Code": { model: "huge", effort: null } } });
  await settle();
  assert.equal((await log()).at(-1), "notice Claude Code: stopped. Claude Code can't use Huge. Codex leads now.");
  assert.match(codex.received[0]!, /Build it/);
});

test("agent options are listed, and only setup problems are explained", async (t) => {
  const { client, codex, claude } = setup(t);
  assert.equal((await client.options({ agent: "Claude Code" })).models[0]!.name, "Big");
  codex.failure = new SetupError("Sign in with ChatGPT using codex login.");
  await assert.rejects(client.options({ agent: "Codex" }), /Sign in with ChatGPT/);
  codex.failure = undefined;
  assert.equal((await client.options({ agent: "Codex" })).effort, "high");
  assert.equal(claude.opened, 0);
});

test("watching sends the current state and then only changes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { client, claude, codex } = setup(t);
  await client.create({ text: "Build it" });
  await settle();
  const controller = new AbortController();
  const stream = await client.watch({ threadId: 1 }, { signal: controller.signal });
  const next = async () => (await stream.next()).value as Change;

  const first = await next();
  assert.deepEqual([first.threads!.length, first.entries.length], [1, 1]);
  const pending = next();
  await claude.emit({ type: "step", text: "Read a.ts" });
  const step = await pending;
  assert.deepEqual([step.threads, step.entries.map((entry) => entry.text)], [null, ["Read a.ts"]]);

  await claude.call("create_task", { title: "Review", message: "Review, please", agent: "Codex" });
  await settle();
  let change = await next();
  while (!change.threads?.[0]!.tasks.length) change = await next();
  assert.equal(change.threads![0]!.tasks[0]!.title, "Review");
  assert.equal(codex.received.length, 1);

  const quiet = next();
  await settle();
  t.mock.timers.tick(heartbeat);
  assert.deepEqual(await quiet, { threads: null, entries: [] });

  const last = stream.next();
  controller.abort();
  assert.equal((await last.catch(() => ({ done: true }))).done, true);
});

test("input is validated and unknown threads are rejected", async (t) => {
  const { client } = setup(t);
  await assert.rejects(client.create({ text: "  " }));
  await assert.rejects(client.send({ threadId: 9, text: "hello" }), /Thread not found/);
  const forged = { threadId: 1, text: "hello", author: "Codex" };
  await assert.rejects(client.send(forged));
});

test("a thread works in the chosen folder, and a missing one is refused", async (t) => {
  const { client, claude, directory, thread } = setup(t);
  const { path } = await client.createFolder({ parent: directory, name: "my app" });
  await client.create({ text: "Build it", folder: path });
  await settle();
  assert.equal(claude.cwd, path);
  assert.equal((await thread()).folder, path);

  await assert.rejects(client.create({ text: "Build it", folder: join(directory, "gone") }), /doesn’t exist/);
  assert.equal((await client.threads()).length, 1);
});

test("agents can't be given the home folder, its parents or folders with credentials", async (t) => {
  const { client, directory } = setup(t);
  const link = join(directory, "innocent");
  symlinkSync(homedir(), link);
  for (const folder of ["/", "~", dirname(homedir()), "~/Library", "~/library/Preferences", link]) {
    await assert.rejects(client.create({ text: "hi", folder }), /inside your home folder|settings or credentials/);
  }
  await assert.rejects(client.create({ text: "hi", folder: "relative/path" }), /full path/);
  assert.deepEqual(await client.threads(), []);
});

test("folders can be browsed and created, and names can't escape the parent", async (t) => {
  const { client, directory } = setup(t);
  mkdirSync(join(directory, "b"));
  mkdirSync(join(directory, "A"));
  mkdirSync(join(directory, ".hidden"));
  const listing = await client.listFolder({ path: directory });
  assert.equal(listing.path, realpathSync.native(directory));
  assert.deepEqual(listing.folders, ["A", "b"]);
  assert.equal(listing.refusal, null);
  assert.notEqual((await client.listFolder({ path: "~" })).refusal, null);

  for (const name of ["../escape", "..", ".git", "a/b", " "]) {
    await assert.rejects(client.createFolder({ parent: directory, name }));
  }
  await assert.rejects(client.createFolder({ parent: directory, name: "b" }), /already exists/);
  await assert.rejects(client.createFolder({ parent: "~", name: "Library" }), /settings or credentials/);
  assert.equal(existsSync(join(directory, "..", "escape")), false);
});

test("threads in worktrees of one repository share a project and can read each other", async (t) => {
  const { client, claude, codex, directory } = setup(t);
  const repo = join(directory, "app");
  const ui = join(directory, "app-ui");
  mkdirSync(repo);
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd: repo, stdio: "ignore" });
  git("init", "--quiet");
  git("commit", "--quiet", "--allow-empty", "-m", "Start");
  git("worktree", "add", "--quiet", "-b", "ui", ui);

  const api = await client.create({ text: "Build the API", folder: repo });
  await settle();
  await claude.call("post_message", { text: "The API uses cookies, not JWT." });
  await claude.emit({ type: "step", text: "Ran npm test" });
  await claude.say("API done.");
  assert.equal(await claude.call("read_project"), "No other threads work on this project.");

  const front = await client.create({ text: "Build the UI", folder: ui });
  const elsewhere = await client.create({ text: "Unrelated", folder: (await client.createFolder({ parent: directory, name: "other" })).path });
  await settle();
  assert.equal(front.projectId, api.projectId);
  assert.notEqual(front.lane, api.lane);
  assert.notEqual(elsewhere.projectId, api.projectId);
  assert.deepEqual((await client.projects()).map(({ name }) => name), ["app", "other"]);

  const overview = await codex.call("read_project");
  assert.match(overview, /Thread 1 "Build the API" in the main worktree\. [\s\S]*User: Build the API[\s\S]*cookies, not JWT[\s\S]*Claude Code: API done\./);
  assert.doesNotMatch(overview, /Build the UI|Unrelated|npm test/);
  const page = await codex.call("read_project", { after: 0 });
  assert.match(page, /^\[thread 1\] #1 User: Build the API\n\n\[thread 1\] #2 Claude Code: The API uses cookies/);

  const sessions = await client.sessions({ projectId: api.projectId! });
  assert.deepEqual(
    sessions.map(({ agent, threadId, lane, source, endedAt }) => [agent, threadId, lane, source, endedAt]),
    [
      ["Codex", 2, front.lane, "harness", null],
      ["Claude Code", 1, api.lane, "harness", null],
    ],
  );
  const entries = await client.projectEntries({ projectId: api.projectId! });
  assert.deepEqual(new Set(entries.map(({ threadId }) => threadId)), new Set([1, 2]));
  assert.equal(entries.some(({ kind }) => kind === "step"), false);
  assert.equal(entries.find(({ text }) => text.includes("cookies"))!.sessionId, sessions[1]!.id);
  await assert.rejects(client.sessions({ projectId: 99 }), /Project not found/);
});

test("the project view shows worktrees as lanes, their commits and files that more than one changed", async (t) => {
  const { client, claude, directory } = setup(t);
  const repo = join(directory, "shop");
  const cart = join(directory, "shop-cart");
  mkdirSync(repo);
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd, stdio: "ignore" });
  const commit = (cwd: string, file: string, message: string) => {
    writeFileSync(join(cwd, file), message);
    git(cwd, "add", file);
    git(cwd, "commit", "--quiet", "-m", message);
  };
  git(repo, "init", "--quiet", "--initial-branch=main");
  commit(repo, "api.ts", "Start");
  git(repo, "worktree", "add", "--quiet", "-b", "cart", cart);
  commit(cart, "cart.ts", "Add cart");
  commit(cart, "api.ts", "Change the API for the cart");
  commit(repo, "readme.md", "Write a readme");
  writeFileSync(join(repo, "api.ts"), "edited on main");

  const thread = await client.create({ text: "Build the cart", folder: cart });
  await settle();
  await claude.call("post_message", { text: "The cart keeps items in local storage." });

  const controller = new AbortController();
  t.after(() => controller.abort());
  const stream = await client.watchProject({ projectId: thread.projectId! }, { signal: controller.signal });
  const view = (await stream.next()).value as ProjectView | null;
  assert(view);
  assert.equal(view.project.name, "shop");
  const { base, lanes, commits, overlaps } = view.git!;
  assert.equal(base, "main");
  assert.deepEqual(
    lanes.map(({ branch, base, changed, ahead, behind }) => [branch, base, changed, ahead, behind]),
    [
      ["main", true, ["api.ts"], 0, 0],
      ["cart", false, [], 2, 1],
    ],
  );
  assert.equal(lanes[1]!.path, thread.lane);
  const subjects = (lane: number) => commits.filter((commit) => commit.lane === lane).map(({ subject }) => subject);
  assert.deepEqual(subjects(0), ["Write a readme", "Start"]);
  assert.deepEqual(subjects(1), ["Change the API for the cart", "Add cart"]);
  assert.equal(lanes[1]!.fork, commits.find(({ subject }) => subject === "Start")!.sha);
  assert.deepEqual(overlaps, [{ file: "api.ts", lanes: [0, 1] }]);
  assert.deepEqual(view.sessions.map(({ agent, lane }) => [agent, lane]), [["Claude Code", thread.lane]]);
  assert.match(view.entries.at(-1)!.text, /local storage/);

  const outside = await client.create({ text: "Plain", folder: (await client.createFolder({ parent: directory, name: "plain" })).path });
  const plain = await client.watchProject({ projectId: outside.projectId! }, { signal: controller.signal });
  assert.equal(((await plain.next()).value as ProjectView).git, null);
});

test("a thread without a folder gets a new one named after the task", async (t) => {
  const { client, claude, directory, thread } = setup(t);
  const text = "Build a Café menu page, with prices and photos!";
  await client.create({ text });
  await settle();
  const first = join(realpathSync.native(directory), "build-a-cafe-menu-page-with-prices-and");
  assert.equal(claude.cwd, first);
  assert.equal((await thread()).folder, first);
  assert(existsSync(join(first, ".git")));

  assert.equal((await client.create({ text })).folder, `${first}-2`);
  assert.match((await client.create({ text: "../../日本語" })).folder, /\/project$/);
  assert.match((await client.create({ text: "x".repeat(300) })).folder, /\/x{40}$/);
});

test("an agent that stopped can't be given work, and a solo thread keeps the work with the lead", async (t) => {
  const { client, claude, codex, log } = setup(t);
  t.mock.method(console, "error", () => {});
  codex.failure = new Error("offline");
  await client.create({ text: "Build it" });
  await settle();
  await claude.call("create_task", { title: "Tests", message: "Tests, please", agent: "Codex" });
  await settle();
  assert.match(
    await claude.call("create_task", { title: "Docs", message: "Docs, please", agent: "Codex" }),
    /^Not created\. Codex has stopped and can't take work/,
  );
  await claude.emit({ type: "step", text: "Ran npm test", failed: true });
  assert((await log()).includes("step Claude Code: Failed: Ran npm test"));

  await client.configure({ threadId: 1, settings: { mode: "solo" } });
  assert.match(await claude.call("ask_agent", { agent: "Codex", question: "Thoughts?" }), /set to solo/);
  assert.match(await claude.call("read_chat"), /^#1 User: Build it/);
});

test("threads in one worktree respect each other's files and message each other's leads", async (t) => {
  const { client, claude, codex, directory } = setup(t);
  const folder = (await client.createFolder({ parent: directory, name: "shop" })).path;
  await client.create({ text: "Build the API", folder });
  await settle();
  await claude.call("create_task", { title: "API", message: "I'll take the API", agent: "Claude Code", files: ["api.ts"] });
  await client.create({ text: "Build the UI", folder });
  await settle();
  assert.match(
    await codex.call("create_task", { title: "Fetch", message: "Calls", agent: "Codex", files: ["api.ts"] }),
    /^Not created\. Thread 1 in this worktree has open task 1 \(Claude Code\) covering api\.ts/,
  );
  assert.match(await codex.call("message_thread", { thread: 1, text: "Can I add a route to api.ts?" }), /^Sent to thread 1 "Build the API"/);
  await claude.say("Started.");
  await settle();
  assert.match(claude.received.at(-1)!, /#\d+ Codex in thread 2: Can I add a route to api\.ts\?/);
  assert.match(await claude.call("message_thread", { thread: 9, text: "Hello?" }), /no other thread 9/);
  const received = (await client.entries({ threadId: 1 })).find(({ fromThread }) => fromThread === 2);
  assert.equal(received?.author, "Codex");
});

test("the user can wake every agent, set a turn budget and run the last message again", async (t) => {
  const { client, claude, codex, log, thread } = setup(t);
  await client.create({ text: "Build it" });
  await settle();
  await claude.say("Built.");
  await client.configure({ threadId: 1, settings: { wake: "everyone", turnBudget: 3 } });
  assert.deepEqual((await thread()).settings, { mode: "team", wake: "everyone", turnBudget: 3 });
  await client.send({ threadId: 1, text: "Both of you look" });
  await settle();
  assert.match(codex.received[0]!, /Both of you look[\s\S]*Claude Code leads/);
  await assert.rejects(client.rerun({ threadId: 1 }), /still working/);
  await claude.say("Looked.");
  await codex.say("Looked too.");

  await client.rerun({ threadId: 1 });
  await settle();
  assert.match(claude.received.at(-1)!, /Both of you look[\s\S]*asked to run the last message again/);
  assert((await log()).includes("notice You: asked to run the last message again"));
});

test("a session in another tool joins a project's board and trades messages with its threads", async (t) => {
  const { client, claude, directory } = setup(t);
  const folder = (await client.createFolder({ parent: directory, name: "shop" })).path;
  await client.create({ text: "Build the API", folder });
  await settle();
  await claude.call("post_message", { text: "The API uses cookies." });

  const joined = await client.join({ folder, agent: "T3 Claude" });
  assert.equal(joined.threadId, 2);
  assert.equal((await client.join({ folder, agent: "T3 Claude" })).threadId, 2);
  assert.deepEqual((await client.threads()).find(({ id }) => id === 2)?.external, "T3 Claude");
  assert.match(await client.brief({ threadId: 2 }), /^Project shop at [\s\S]*thread 2\.[\s\S]*Working now:\n- Claude Code[\s\S]*Thread 1 "Build the API"[\s\S]*cookies/);

  assert.match(await client.post({ threadId: 2, text: "I'm rewriting the docs." }), /Posted/);
  assert.match(await claude.call("read_project"), /T3 Claude: I'm rewriting the docs\./);
  assert.match(await client.ask({ threadId: 2, to: 1, text: "Which auth do you use?" }), /^Sent to thread 1/);
  await claude.say("Posted the API notes.");
  await settle();
  assert.match(claude.received.at(-1)!, /T3 Claude in thread 2: Which auth do you use\?/);

  await claude.call("message_thread", { thread: 2, text: "Cookies, set by /login." });
  assert.match(await client.inbox({ threadId: 2 }), /^#\d+ Claude Code in thread 1: Cookies, set by \/login\.$/);
  assert.equal(await client.inbox({ threadId: 2 }), "No new messages.");
  assert.match(await client.read({ threadId: 2, after: 0 }), /^\[thread 1\] #1 User: Build the API/);
  await assert.rejects(client.rerun({ threadId: 2 }), /session in another tool/);
  await assert.rejects(client.inbox({ threadId: 1 }), /didn't join over MCP/);

  const open = () => client.sessions({ projectId: joined.projectId }).then((all) => all.filter((session) => session.source === "mcp" && !session.endedAt));
  assert.equal((await open()).length, 1);
  await client.leave({ threadId: 2 });
  assert.equal((await open()).length, 0);
});

test("a project whose threads post a lot gets a summary that new sessions read first", async (t) => {
  const { client, claude, codex, directory } = setup(t);
  const folder = (await client.createFolder({ parent: directory, name: "shop" })).path;
  await client.create({ text: "Build the API", folder });
  await client.create({ text: "Build the UI", folder });
  await settle();
  await longPosts(claude, 13);
  await claude.say("API done.");
  await settle();
  assert.match(claude.received.at(-1)!, /Write a summary that stands in for their messages up to #\d+/);
  await claude.say("The API uses cookies and the UI calls /login.");
  await settle();
  assert.match(await codex.call("read_project"), /^Summary of the whole project, covering messages up to #\d+:\nThe API uses cookies/);
  const usage = await client.projectUsage({ projectId: (await client.threads())[0]!.projectId! });
  assert(Array.isArray(usage));
});

test("long summaries are cut at a sentence and say so", () => {
  const text = "One sentence. ".repeat(500);
  const short = shorten(text, 100);
  assert.match(short, /^(One sentence\. )*One sentence\.\n\n\[Shortened from 7000 characters\.\]$/);
  assert.equal(shorten("Short."), "Short.");
});
