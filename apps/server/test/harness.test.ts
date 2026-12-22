import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { AgentName } from "@harness/contracts";
import type { AgentEvent, AgentProvider, AgentTool } from "@harness/providers";
import { createRouterClient } from "@orpc/server";
import { createHarness } from "../src/harness.ts";
import { openStore } from "../src/store.ts";
import { turnsPerMessage } from "../src/team.ts";

const settle = async () => {
  for (let i = 0; i < 5; i++) await setImmediate();
};

function fakeAgent() {
  let events = new PassThrough({ objectMode: true });
  let tools: AgentTool[] = [];
  const agent = {
    received: [] as string[],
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
      const tool = tools.find((tool) => tool.name === name)!;
      return tool.run(tool.input.parse(input));
    },
  };
  const provider: AgentProvider = {
    async open(options) {
      agent.opened++;
      agent.cwd = options.cwd;
      await agent.ready;
      if (agent.failure) throw agent.failure;
      const stream = new PassThrough({ objectMode: true });
      events = stream;
      tools = options.tools;
      return {
        events: stream,
        async send(text) {
          agent.received.push(text);
        },
        async interrupt() {
          stream.write({ type: "turn.ended", outcome: "interrupted", text: "" });
        },
        async close() {
          stream.end();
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

test("both agents see a new task and only the first claim leads", async (t) => {
  const { client, claude, codex, thread } = setup(t);
  await client.create({ text: "Build a parser\nwith tests" });
  await settle();
  assert.match(claude.received[0]!, /Build a parser[\s\S]*Nobody has picked this up/);
  assert.match(codex.received[0]!, /Build a parser/);

  assert.match(await codex.call("claim_task"), /You lead/);
  assert.match(await claude.call("claim_task"), /Codex already leads/);
  const { title, lead } = await thread();
  assert.deepEqual([title, lead], ["Build a parser", "Codex"]);
});

test("an agent that starts after the claim doesn't spend a turn", async (t) => {
  const { client, claude, codex, thread } = setup(t);
  let open = () => {};
  claude.ready = new Promise((resolve) => (open = resolve));
  await client.create({ text: "Quick question" });
  await settle();
  await codex.call("claim_task");
  open();
  await settle();
  assert.deepEqual(claude.received, []);
  assert.equal((await thread()).agents[0]!.state, "idle");
});

test("agents coordinate on the board and only the lead's final message reaches the user", async (t) => {
  const { client, claude, codex, log, thread } = setup(t);
  await client.create({ text: "Build it" });
  await settle();
  await codex.call("claim_task");
  await claude.call("claim_task");
  await claude.say("Standing by.");

  await codex.call("post_message", { text: "Starting on src/", notify: false });
  await settle();
  assert.equal(claude.received.length, 1);

  await codex.call("post_message", { text: "Please write the tests", notify: true });
  await settle();
  assert.match(claude.received[1]!, /Starting on src\/[\s\S]*Please write the tests[\s\S]*Codex leads/);

  const reply = codex.call("wait_for_message");
  await settle();
  assert.equal((await thread()).agents[1]!.state, "waiting");
  await claude.emit({ type: "step", text: "Edited test.ts" });
  await claude.call("post_message", { text: "Tests are ready", notify: true });
  assert.match(await reply, /Tests are ready/);
  await claude.say("Done.");
  await codex.say("Built and tested.");

  assert.deepEqual(await log(), [
    "chat You: Build it",
    "notice Codex: picked up the task",
    "board Codex: Starting on src/",
    "board Codex: Please write the tests",
    "step Claude Code: Edited test.ts",
    "board Claude Code: Tests are ready",
    "chat Codex: Built and tested.",
  ]);
});

test("a reply that arrives after the lead's turn wakes the lead, and NO_UPDATE stays hidden", async (t) => {
  const { client, claude, codex, log } = setup(t);
  await client.create({ text: "Build it" });
  await settle();
  await codex.call("claim_task");
  await codex.say("Asked Claude Code for a review.");
  await claude.call("post_message", { text: "Looks good", notify: true });
  await settle();
  assert.match(codex.received[1]!, /Looks good[\s\S]*You lead/);
  await codex.say("NO_UPDATE");
  assert.equal((await log()).at(-1), "board Claude Code: Looks good");
});

test("waiting returns at once when nobody else is working", async (t) => {
  const { client, claude, codex } = setup(t);
  await client.create({ text: "Build it" });
  await settle();
  await codex.call("claim_task");
  const waiting = codex.call("wait_for_message");
  await claude.say("");
  assert.match(await waiting, /Nobody else is working/);
});

test("follow-ups go to the lead only", async (t) => {
  const { client, claude, codex, log } = setup(t);
  await client.create({ text: "One" });
  await settle();
  await codex.call("claim_task");
  await codex.say("First answer");
  await claude.say("");
  await client.send({ threadId: 1, text: "Two" });
  await settle();
  assert.match(codex.received[1]!, /Two/);
  assert.equal(claude.received.length, 1);
  assert.equal(codex.opened, 1);
  await codex.say("Second answer");
  assert.equal((await log()).at(-1), "chat Codex: Second answer");
});

test("an answer without a claim still reaches the user", async (t) => {
  const { client, claude, log, thread } = setup(t);
  await client.create({ text: "hello" });
  await settle();
  await claude.say("Hi there");
  assert.equal((await log()).at(-1), "chat Claude Code: Hi there");
  assert.equal((await thread()).lead, "Claude Code");
});

test("the other agent can take over when the lead fails", async (t) => {
  const { client, claude, codex, log, thread } = setup(t);
  await client.create({ text: "Build it" });
  await settle();
  await codex.call("claim_task");
  await claude.say("");
  await codex.emit({ type: "error", message: "Codex failed." });
  assert.equal((await thread()).lead, null);
  assert.match(claude.received[1]!, /Codex stopped\. Codex failed\.[\s\S]*Nobody has picked this up/);
  await claude.call("claim_task");
  await claude.say("Finished it.");
  assert.equal((await log()).at(-1), "chat Claude Code: Finished it.");
});

test("a failed start hides diagnostics and leaves the other agent working", async (t) => {
  const { client, claude, codex, thread, log } = setup(t);
  t.mock.method(console, "error", () => {});
  codex.failure = new Error("private diagnostic");
  await client.create({ text: "hello" });
  await settle();
  assert.deepEqual(
    (await thread()).agents.map((agent) => agent.state),
    ["working", "error"],
  );
  assert(!JSON.stringify([await thread(), await log()]).includes("private diagnostic"));
  await claude.say("Hi");
  assert.equal(claude.received.length, 1);
});

test("stop interrupts everyone and nothing restarts until the user writes again", async (t) => {
  const { client, claude, codex, thread } = setup(t);
  await client.create({ text: "Build it" });
  await settle();
  await codex.call("claim_task");
  await codex.call("post_message", { text: "Help?", notify: true });
  await client.stop({ threadId: 1 });
  await settle();
  assert.deepEqual(
    (await thread()).agents.map((agent) => agent.state),
    ["idle", "idle"],
  );
  assert.equal(claude.received.length, 1);
  await client.send({ threadId: 1, text: "Go on" });
  await settle();
  assert.match(codex.received[1]!, /Go on/);
  assert.equal(codex.opened, 1);
});

test("agents can't keep waking each other forever", async (t) => {
  const { client, claude, codex, log } = setup(t);
  await client.create({ text: "Chat" });
  await settle();
  await codex.call("claim_task");
  await claude.say("");
  for (let i = 0; i < turnsPerMessage * 2; i++) {
    await codex.call("post_message", { text: "ping", notify: true });
    await settle();
    await claude.say("");
  }
  assert.equal(claude.received.length, turnsPerMessage);
  assert.equal((await log()).filter((line) => line.includes("turn limit")).length, 1);
});

test("a restart keeps the history, flags interrupted work and recaps the conversation", async (t) => {
  const { client, claude, codex, store, providers, directory } = setup(t, "board.sqlite");
  await client.create({ text: "Remember the number 7" });
  await settle();
  await codex.call("claim_task");
  await codex.say("Noted.");
  assert.equal(store.thread(1)!.running, 1);

  const restarted = createHarness(store, providers, directory);
  t.after(() => restarted.close());
  const next = createRouterClient(restarted.router);
  assert.match((await next.entries({ threadId: 1 })).at(-1)!.text, /restarted while agents were working/);
  await next.send({ threadId: 1, text: "Which number?" });
  await settle();
  assert.match(codex.received.at(-1)!, /rejoining[\s\S]*number 7[\s\S]*Noted\.[\s\S]*Which number\?/);
  assert.equal(claude.received.length, 1);
});

test("input is validated and unknown threads are rejected", async (t) => {
  const { client } = setup(t);
  await assert.rejects(client.create({ text: "  " }));
  await assert.rejects(client.send({ threadId: 9, text: "hello" }), /Thread not found/);
  const forged = { threadId: 1, text: "hello", author: "Codex" };
  await assert.rejects(client.send(forged));
});

test("a thread works in the chosen folder, and a missing one is refused", async (t) => {
  const { client, codex, directory, thread } = setup(t);
  const { path } = await client.createFolder({ parent: directory, name: "my app" });
  await client.create({ text: "Build it", folder: path });
  await settle();
  assert.equal(codex.cwd, path);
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

test("a thread without a folder gets a new one named after the task", async (t) => {
  const { client, codex, directory, thread } = setup(t);
  const text = "Build a Café menu page, with prices and photos!";
  await client.create({ text });
  await settle();
  const first = join(realpathSync.native(directory), "build-a-cafe-menu-page-with-prices-and");
  assert.equal(codex.cwd, first);
  assert.equal((await thread()).folder, first);
  assert(existsSync(join(first, ".git")));

  assert.equal((await client.create({ text })).folder, `${first}-2`);
  assert.match((await client.create({ text: "../../日本語" })).folder, /\/project$/);
  assert.match((await client.create({ text: "x".repeat(300) })).folder, /\/x{40}$/);
});
