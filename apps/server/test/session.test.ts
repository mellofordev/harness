import assert from "node:assert/strict";
import test from "node:test";
import type { Change } from "@harness/contracts";
import { SetupError } from "@harness/providers";
import { createRouterClient } from "@orpc/server";
import { readLimit } from "../src/board.ts";
import { createHarness, heartbeat } from "../src/harness.ts";
import { openStore } from "../src/store.ts";
import { shorten } from "../src/summaries.ts";
import { settle, setup } from "./setup.ts";

test("a request wakes every installed agent, and messages on the board wake the others", async (t) => {
  const { start, claude, codex, session, log } = setup(t);
  await start("Find a faster sort");
  for (const agent of [claude, codex]) {
    assert.match(agent.received[0]!, /^#1 User: Find a faster sort$/);
    assert.match(agent.instructions, /You are in session 1,[\s\S]*Searching the web/);
    assert.equal(agent.web, true);
  }
  await codex.say("I'll leave it to them.");
  assert.deepEqual((await session()).agents.map(({ state }) => state), ["working", "idle"]);

  await claude.call("post_message", { text: "Radix is 2x slower on short arrays." });
  await settle();
  assert.match(codex.received[1]!, /Claude Code: Radix is 2x slower/);
  await claude.say("");
  await codex.call("post_message", { text: "Which length did you test?", to: "Claude Code" });
  await settle();
  assert.match(claude.received[1]!, /Codex to Claude Code: Which length/);
  assert.equal((await log()).filter((line) => line.startsWith("chat")).length, 1);
});

test("only agents that are installed join, and one that was installed later joins on the next message", async (t) => {
  const { client, start, session, claude, codex, installed } = setup(t, { installed: ["Codex"] });
  await start("Is 91 prime?");
  assert.deepEqual((await session()).agents.map(({ name }) => name), ["Codex"]);
  assert.match(codex.instructions, /you work alone/);
  await codex.say("No, 91 = 7 × 13.");
  assert.deepEqual([(await session()).status, (await session()).answer], ["answered", "No, 91 = 7 × 13."]);

  installed.unshift("Claude Code");
  await client.reply({ sessionId: 1, text: "And 97?" });
  await settle();
  assert.equal((await session()).agents.length, 2);
  assert.match(claude.received[0]!, /Is 91 prime\?[\s\S]*91 = 7 × 13[\s\S]*And 97\?/);
});

test("one agent answers for everyone, and only it can correct the answer", async (t) => {
  const { client, start, claude, codex, log } = setup(t);
  await start("Is 91 prime?");
  assert.equal(await claude.call("answer", { text: "Yes." }), "Answered.");
  assert.match(await codex.call("answer", { text: "No." }), /^Not sent\. Claude Code already answered/);
  await claude.say("Answered.");
  await codex.call("post_message", { text: "91 is 7 times 13.", to: "Claude Code" });
  await codex.say("");
  await settle();
  assert.match(claude.received[1]!, /7 times 13[\s\S]*You have already answered/);
  await claude.call("answer", { text: "Correction: no, 91 = 7 × 13." });
  await claude.say("");
  assert.deepEqual(
    (await log()).filter((line) => line.startsWith("chat")),
    ["chat You: Is 91 prime?", "chat Claude Code: Yes.", "chat Claude Code: Correction: no, 91 = 7 × 13."],
  );
  assert.deepEqual([claude.received.length, codex.received.length], [2, 1]);

  await client.reply({ sessionId: 1, text: "And 97?" });
  await settle();
  assert.match(await codex.call("answer", { text: "Yes, 97 is prime." }), /^Answered/);
});

test("when everyone stops without answering, one agent is asked to, once", async (t) => {
  const { start, claude, codex, log } = setup(t);
  await start("Prove it");
  await claude.call("post_message", { text: "Induction fails at n = 2." });
  await codex.say("Still thinking.");
  await settle();
  assert.match(codex.received[1]!, /Induction fails/);
  await codex.say("I agree.");
  await claude.say("Nothing to add.");
  await settle();
  assert.match(claude.received[1]!, /Harness asked Claude Code to answer[\s\S]*Call answer now/);
  await claude.say("No proof yet. Induction fails at n = 2.");
  await settle();
  assert.equal((await log()).at(-1), "chat Claude Code: No proof yet. Induction fails at n = 2.");
  assert.deepEqual([claude.received.length, codex.received.length], [2, 2]);
});

test("waiting returns at once when nobody else is working", async (t) => {
  const { start, claude, codex } = setup(t);
  await start("Look into it");
  await codex.say("");
  assert.equal(await claude.call("wait_for_message"), "Nobody else is working.");
});

test("a session carries on when an agent stops, and recovers on the next message", async (t) => {
  const { client, start, claude, codex, session, log } = setup(t);
  t.mock.method(console, "error", () => {});
  claude.failure = new Error("secret path");
  codex.failure = new SetupError("Sign in again.");
  await start("hello");
  const before = await session();
  assert.equal(before.status, "stopped");
  assert.deepEqual(before.agents.map(({ error }) => error), ["Could not start a turn. Check the CLI and your subscription login.", "Sign in again."]);
  assert((await log()).includes("notice Codex: stopped. Sign in again."));

  claude.failure = undefined;
  await client.reply({ sessionId: 1, text: "again" });
  await settle();
  assert.match(claude.received[0]!, /hello[\s\S]*again/);
  assert.match(await claude.call("post_message", { text: "Hi", to: "Codex" }), /^Not posted\. Codex has stopped: Sign in again\./);
});

test("stop interrupts everyone and nothing restarts until the user writes again", async (t) => {
  const { client, start, claude, codex, session } = setup(t);
  await start("Build it");
  await codex.say("");
  await claude.call("post_message", { text: "Halfway" });
  await settle();
  await client.stop({ sessionId: 1 });
  await settle();
  assert.deepEqual([(await session()).status, ...(await session()).agents.map(({ state }) => state)], ["stopped", "idle", "idle"]);
  assert.deepEqual([claude.received.length, codex.received.length], [1, 2]);
  await client.reply({ sessionId: 1, text: "Go on" });
  await settle();
  assert.match(claude.received[1]!, /User stopped the agents[\s\S]*Go on/);
  assert.equal(claude.opened, 1);
});

test("agents can't keep waking each other forever, but the request still gets an answer", async (t) => {
  const { start, claude, codex, log } = setup(t);
  await start("Chat");
  for (let i = 0; i < 24; i++) {
    await claude.call("post_message", { text: "ping" });
    await settle();
    await codex.say("");
  }
  assert.equal(codex.received.length, 12);
  assert.equal((await log()).filter((line) => line.includes("turn limit")).length, 1);
  await claude.say("");
  assert((await log()).some((line) => line.includes("asked Claude Code to answer")));
});

test("a restart keeps the history and waits for the user", async (t) => {
  const { start, claude, store, providers, directory } = setup(t, { path: "board.sqlite" });
  await start("Remember the number 7");
  await claude.call("post_message", { text: "Noted." });

  const restarted = createHarness(store, providers, directory);
  t.after(() => restarted.close());
  const next = createRouterClient(restarted.router);
  assert.match((await next.messages({ sessionId: 1 })).at(-1)!.text, /restarted while agents were working/);
  assert.equal(claude.received.length, 1);
  await next.reply({ sessionId: 1, text: "Which number?" });
  await settle();
  assert.match(claude.received.at(-1)!, /remember nothing[\s\S]*number 7[\s\S]*Which number\?/);
});

test("a failed save changes nothing that agents or the user can see", async (t) => {
  const { start, claude, store, log } = setup(t);
  await start("Build it");
  const before = await log();
  const commit = t.mock.method(store, "commit", () => {
    throw new Error("disk full");
  });
  await assert.rejects(claude.call("post_message", { text: "Halfway" }), /disk full/);
  commit.mock.restore();
  assert.deepEqual(await log(), before);
});

const longPosts = async (agent: ReturnType<typeof setup>["claude"], count: number) => {
  for (let i = 0; i < count; i++) await agent.call("post_message", { text: `finding ${i} ${"x".repeat(3900)}` });
};

test("read_board returns long boards in pages", async (t) => {
  const { start, claude } = setup(t);
  await start("Build it");
  await longPosts(claude, 6);
  const page = await claude.call("read_board");
  assert(page.length < readLimit + 1000);
  const after = Number(page.match(/Call read_board with after (\d+)/)![1]);
  const rest = await claude.call("read_board", { after });
  const found = [...(page + rest).matchAll(/finding (\d)/g)].map((match) => match[1]);
  assert.deepEqual(found, ["0", "1", "2", "3", "4", "5"]);
  assert.doesNotMatch(rest, /More messages follow/);
});

test("an agent that was away gets recent messages and a pointer to older ones", async (t) => {
  const { start, claude, codex } = setup(t);
  let connect = () => {};
  codex.ready = new Promise((resolve) => (connect = resolve));
  await start("Build it");
  await longPosts(claude, 8);
  connect();
  await settle();
  assert.match(codex.received[0]!, /older messages aren't shown[\s\S]*Build it[\s\S]*finding 7/);
  assert.doesNotMatch(codex.received[0]!, /finding 0/);
  assert(codex.received[0]!.length < readLimit + 1000);
});

test("a long board gets a checkpoint once everyone is done, and the originals stay", async (t) => {
  const { client, start, claude, log } = setup(t, { installed: ["Claude Code"] });
  await start("Build it");
  await longPosts(claude, 19);
  await claude.say("Built.");
  assert.match(claude.received[1]!, /Write a checkpoint that stands in for messages up to #11/);
  await claude.say("We chose ES modules (#4).");
  assert.equal((await log()).filter((line) => line.startsWith("checkpoint")).length, 1);

  await client.reply({ sessionId: 1, text: "Now add docs" });
  await settle();
  assert.match(claude.received[2]!, /Now add docs/);
  const board = await claude.call("read_board");
  assert.match(board, /^Checkpoint of messages up to #11:\nWe chose ES modules \(#4\)\.\n\n#12 /);
  assert.match(await claude.call("read_board", { after: 1 }), /finding 0 /);
});

test("a failed checkpoint isn't retried until the board grows again", async (t) => {
  const { start, claude } = setup(t, { installed: ["Claude Code"] });
  await start("Build it");
  await longPosts(claude, 19);
  await claude.say("Built.");
  await claude.say("");
  await settle();
  assert.equal(claude.received.length, 2);
  assert.doesNotMatch(await claude.call("read_board"), /Checkpoint/);
});

test("token usage is recorded for each session, agent, model and kind of turn", async (t) => {
  const { client, start, claude } = setup(t, { installed: ["Claude Code"] });
  const tokens = { input: 3, output: 5, cacheRead: 10, cacheWrite: 0, reasoning: 2 };
  await start("Build it");
  await claude.emit({ type: "usage", models: [{ model: "big", tokens }] });
  await claude.emit({ type: "usage", models: [{ model: "big", tokens }, { model: null, tokens }] });
  await longPosts(claude, 19);
  await claude.say("Built.");
  await claude.emit({ type: "usage", models: [{ model: "big", tokens }] });
  await claude.say("Checkpoint.");
  const row = { sessionId: 1, agent: "Claude Code", ...tokens };
  assert.deepEqual(await client.usage({ projectId: 1 }), [
    { ...row, model: "big", purpose: "turn", requests: 2, input: 6, output: 10, cacheRead: 20, reasoning: 4 },
    { ...row, model: null, purpose: "turn", requests: 1 },
    { ...row, model: "big", purpose: "checkpoint", requests: 1 },
  ]);
  await assert.rejects(client.usage({ projectId: 9 }), /Project not found/);
});

test("watching sends the current state and then only changes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { client, start, claude } = setup(t);
  await start("Build it");
  const controller = new AbortController();
  const stream = await client.watch({ sessionId: 1 }, { signal: controller.signal });
  const next = async () => (await stream.next()).value as Change;

  const first = await next();
  assert.deepEqual([first.overview!.projects.length, first.overview!.sessions.length, first.messages.length], [1, 1, 1]);
  const pending = next();
  await claude.emit({ type: "step", text: "Read a.ts" });
  const step = await pending;
  assert.deepEqual([step.overview, step.messages.map(({ text }) => text)], [null, ["Read a.ts"]]);

  const post = next();
  await claude.call("post_message", { text: "Found it" });
  assert.equal((await post).overview!.sessions[0]!.replies, 1);

  let quiet: Change;
  do {
    const pending = next();
    await settle();
    t.mock.timers.tick(heartbeat);
    quiet = await pending;
  } while (quiet.overview || quiet.messages.length);

  const last = stream.next();
  controller.abort();
  assert.equal((await last.catch(() => ({ done: true }))).done, true);
});

test("long summaries are cut at a sentence and say so", () => {
  const short = shorten("One sentence. ".repeat(500), 100);
  assert.match(short, /^(One sentence\. )*One sentence\.\n\n\[Shortened from 7000 characters\.\]$/);
  assert.equal(shorten("Short."), "Short.");
});

test("a message reaches an agent in the middle of its turn, once", async (t) => {
  const { start, claude, codex } = setup(t);
  codex.steer = async () => true;
  await start("Look into it");
  await claude.call("post_message", { text: "The cache is the bottleneck." });
  await settle();
  assert.match(codex.steered[0]!, /arrived while you work[\s\S]*Claude Code: The cache is the bottleneck\./);
  await codex.emit({ type: "step", text: "Ran the benchmark" });
  assert.doesNotMatch(await codex.call("read_board"), /New messages/);
  await codex.say("");
  await settle();
  assert.deepEqual([codex.steered.length, codex.received.length], [1, 1]);
});

test("a message that a turn may have ended without reading is delivered again", async (t) => {
  const { start, claude, codex } = setup(t);
  claude.steer = codex.steer = async () => true;
  claude.readsSteers = true;
  await start("Look into it");
  await claude.call("post_message", { text: "Found a counterexample." });
  await settle();
  await codex.say("Done.");
  await settle();
  assert.equal(codex.steered.length, 1);
  assert.match(codex.received[1]!, /Found a counterexample/);

  await codex.call("post_message", { text: "It holds up." });
  await settle();
  assert.equal(claude.steered.length, 1);
  await claude.say("Thanks.");
  await settle();
  assert.equal(claude.received.length, 1);
});

test("a message that can't join the turn waits for the next tool call or turn", async (t) => {
  const { start, claude, codex } = setup(t);
  let refuse = (_: boolean) => {};
  codex.steer = () => new Promise((resolve) => (refuse = resolve));
  await start("Look into it");
  await claude.call("post_message", { text: "First" });
  await settle();
  await codex.say("Done.");
  refuse(false);
  await settle();
  assert.match(codex.received[1]!, /First/);

  codex.steer = async () => Promise.reject(new Error("gone"));
  await claude.call("post_message", { text: "Second" });
  await settle();
  assert.match(await codex.call("read_board"), /New messages:[\s\S]*Second/);
  await claude.call("post_message", { text: "Third" });
  await settle();
  assert.equal(codex.steered.length, 2);
  await codex.say("");
  await settle();
  assert.match(codex.received[2]!, /Third/);
});

test("a follow-up that arrives mid-turn still gets its own answer", async (t) => {
  const { client, start, claude, codex, log, session } = setup(t);
  claude.steer = codex.steer = async () => true;
  await start("One");
  await client.reply({ sessionId: 1, text: "Two" });
  await settle();
  assert.match(claude.steered[0]!, /User: Two/);
  await claude.call("answer", { text: "First" });
  assert.equal((await session()).status, "working");
  await claude.call("answer", { text: "Second" });
  assert.deepEqual((await log()).slice(-2), ["chat Claude Code: First", "chat Claude Code: Second"]);
  assert.match(await codex.call("answer", { text: "Third" }), /^Not sent/);
});

test("shutting down while a message is on its way into a turn is safe", async (t) => {
  const { claude, codex, providers, directory } = setup(t);
  let accept = (_: boolean) => {};
  codex.steer = () => new Promise((resolve) => (accept = resolve));
  const store = openStore(":memory:");
  const harness = createHarness(store, providers, directory);
  const client = createRouterClient(harness.router);
  await client.start({ text: "Look into it" });
  await settle();
  await claude.call("post_message", { text: "First" });
  await settle();
  harness.close();
  store.close();
  accept(true);
  await settle();
});

test("an agent with a crowded context writes notes and carries on with a new connection", async (t) => {
  const { start, claude, codex, log, session } = setup(t);
  await start("Find the fastest sort");
  await claude.emit({ type: "context", used: 130_000, size: 200_000 });
  assert.equal((await session()).agents[0]!.context, 0.65);
  await claude.say("");
  assert.equal(claude.opened, 1, "nothing is compacted until the agent is needed again");

  await codex.call("post_message", { text: "Radix looks good." });
  await settle();
  assert.match(claude.received[1]!, /Write notes for yourself/);
  assert.equal((await session()).agents[0]!.state, "working");
  await claude.say("I ruled out bubble sort.");
  await settle();
  assert.equal(claude.opened, 2);
  assert.match(claude.received[2]!, /Find the fastest sort[\s\S]*Your own notes[\s\S]*I ruled out bubble sort\.[\s\S]*Radix looks good\./);
  assert((await log()).includes("notice Claude Code: compacted its context and carries on with its notes"));
  assert.equal((await log()).some((line) => line.startsWith("chat Claude")), false);
  assert.equal((await session()).agents[0]!.context, undefined);
});

test("stopping or failing while compacting doesn't lose the message", async (t) => {
  const { client, start, claude, codex } = setup(t);
  await start("Find the fastest sort");
  await claude.emit({ type: "context", used: 250_000, size: 1_000_000 });
  await claude.say("");
  await codex.call("post_message", { text: "Radix looks good." });
  await settle();
  await client.stop({ sessionId: 1 });
  await settle();
  assert.equal(claude.opened, 1);
  await client.reply({ sessionId: 1, text: "Go on" });
  await settle();
  assert.equal(claude.opened, 2);
  assert.match(claude.received.at(-1)!, /Radix looks good[\s\S]*Go on/);

  await claude.emit({ type: "context", used: 250_000, size: 1_000_000 });
  await claude.say("");
  await codex.call("post_message", { text: "Merge too." });
  await settle();
  await claude.emit({ type: "error", message: "Too long" });
  assert.equal(claude.opened, 3);
  assert.match(claude.received.at(-1)!, /Merge too/);
});
