import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { SetupError } from "@harness/providers";
import { createRouterClient } from "@orpc/server";
import { createHarness } from "../src/harness.ts";
import { openStore } from "../src/store.ts";
import { connection, settle, setup } from "./setup.ts";

test("every request gets its own session, and sessions see each other in short", async (t) => {
  const { client, start, claude, codex, session, log } = setup(t);
  await start("Find the fastest sort");
  await start("Check the memory use");
  assert.deepEqual([claude.opened, codex.opened], [2, 2]);
  assert.match(claude.received[1]!, /^#\d+ User: Check the memory use\n\nOther sessions in this project:\n1 \(working\) Find the fastest sort$/);
  const first = connection(claude, 0);
  const second = connection(claude, 1);

  await first.call("post_message", { text: "Radix takes 3 ms." });
  assert.equal((await log(2)).some((line) => line.includes("3 ms")), false);
  assert.match(await second.call("read_sessions"), /Session 1 "Find the fastest sort", working\.[\s\S]*Radix takes 3 ms/);
  await first.call("answer", { text: "Radix wins." });
  await first.say();
  await connection(codex, 0).say();
  await connection(codex, 0).say();
  assert.equal((await session(1)).status, "answered");
  assert.match(await second.call("read_sessions"), /Session 1 "Find the fastest sort", answered\.[\s\S]*Answer: Radix wins\./);
  assert.match(await second.call("read_sessions", { session: 1 }), /Radix takes 3 ms[\s\S]*Radix wins/);
  assert.match(await second.call("read_sessions", { session: 9 }), /no session 9/);
});

test("what the user writes reaches sessions opened from there, in the middle of a turn, and leaves the others alone", async (t) => {
  const { client, start, claude, log } = setup(t, { installed: ["Claude Code"] });
  claude.steer = async () => true;
  await start("Find the fastest sort");
  await start("Something unrelated");
  await connection(claude, 0).call("open_session", { title: "Radix", message: "Radix" });
  await connection(claude, 0).call("open_session", { title: "Merge", message: "Merge" });
  await settle();
  await connection(claude, 2).call("open_session", { title: "Radix memory", message: "Memory" });
  await settle();
  await connection(claude, 3).say("Merge takes 9 ms.");
  claude.steered.length = 0;

  await client.reply({ sessionId: 1, text: "Only integers matter" });
  await settle();
  const reached = async (id: number) => (await log(id)).filter((line) => line.includes("integers")).length;
  assert.deepEqual([await reached(1), await reached(2), await reached(3), await reached(4), await reached(5)], [1, 0, 1, 0, 1]);
  assert.equal(claude.steered.filter((text) => /#\d+ User in session 1: Only integers matter/.test(text)).length, 2);
  await connection(claude, 4).say("4 MB.");
  assert.equal((await log(5)).at(-1), "chat Claude Code: 4 MB.");
});

test("an agent can open a session, and the answer comes back to it", async (t) => {
  const { start, claude, codex, session } = setup(t);
  await start("Find the fastest sort");
  const main = connection(claude, 0);
  const peer = connection(codex, 0);
  assert.equal(await main.call("open_session", { title: "Radix", message: "Measure radix sort." }), "Opened session 2. Its answer will wake you.");
  await settle();
  const opened = await session(2);
  assert.deepEqual([opened.title, opened.author, opened.openedFrom, opened.agents.length], ["Radix", "Claude Code", 1, 2]);
  assert.match(claude.received[1]!, /^#\d+ Claude Code in session 1: Measure radix sort\./);

  await peer.call("answer", { text: "A session is on it." });
  await main.say();
  await peer.say();
  assert.equal((await session(1)).status, "waiting");
  const before = codex.received.length;
  assert.equal(await connection(claude, 1).call("answer", { text: "3 ms." }), "Answered, and sent to the session that asked.");
  await settle();
  assert.match(claude.received.at(-1)!, /Claude Code in session 2: 3 ms\./);
  assert.equal(codex.received.length, before, "only the agent that opened it wakes");
  assert.equal(await main.call("answer", { text: "Radix, at 3 ms." }), "Answered.");
  assert.equal(await connection(claude, 1).call("answer", { text: "Correction: 4 ms." }), "Answered.");
});

test("sessions that agents open can open more, and everyone waits for the last one", async (t) => {
  const { start, claude, session, log } = setup(t, { installed: ["Claude Code"] });
  await start("One");
  await connection(claude, 0).call("open_session", { title: "Two", message: "Two" });
  await settle();
  await connection(claude, 1).call("open_session", { title: "Three", message: "Three" });
  await settle();
  await connection(claude, 0).say("Waiting");
  await connection(claude, 1).say("Waiting");
  assert.deepEqual([(await session(1)).status, (await session(2)).status], ["waiting", "waiting"]);
  await connection(claude, 2).say("Third");
  await connection(claude, 1).say("Second");
  await connection(claude, 0).say("First");
  assert.deepEqual([await session(1), await session(2), await session(3)].map(({ answer }) => answer), ["First", "Second", "Third"]);
  assert.equal((await log(1)).some((line) => line.includes("without an answer")), false);
});

test("agents can only open so many sessions at once, and for one request", async (t) => {
  const { client, start, claude } = setup(t, { installed: ["Claude Code"] });
  await start("Go wide");
  const main = connection(claude, 0);
  const open = async () => {
    const result = await main.call("open_session", { title: "Part", message: "Part" });
    await settle();
    return result;
  };
  for (let i = 0; i < 6; i++) assert.match(await open(), /^Opened/);
  assert.match(await open(), /already have 6 sessions working/);
  for (let i = 1; i <= 6; i++) await connection(claude, i).say("Done");
  for (let i = 0; i < 6; i++) assert.match(await open(), /^Opened/);
  for (let i = 7; i <= 12; i++) await connection(claude, i).say("Done");
  assert.match(await open(), /opened 12 sessions since the user last wrote/);
  await client.reply({ sessionId: 1, text: "Go on" });
  assert.match(await open(), /^Opened/);
});

test("sessions message each other, and a finished one answers again", async (t) => {
  const { client, start, claude, codex, session } = setup(t, { installed: ["Claude Code"] });
  await start("Find the fastest sort");
  await start("Check the memory use");
  const [first, second] = [connection(claude, 0), connection(claude, 1)];
  assert.match(await first.call("message_session", { session: 2, text: "Radix needs a buffer." }), /^Sent to session 2 "Check the memory use"\./);
  assert.match(await second.call("read_board"), /Claude Code in session 1: Radix needs a buffer\./);
  await second.say("8 MB.");
  assert.match(await first.call("message_session", { session: 2, text: "And in place?" }), /had finished\. Its answer will wake you/);
  await settle();
  assert.match(claude.received.at(-1)!, /Claude Code in session 1: And in place\?/);
  await second.say("4 MB.");
  assert.match(await first.call("read_board"), /in session 2: 4 MB\./);
  assert.equal((await session(2)).answer, "4 MB.");
  assert.match(await first.call("message_session", { session: 9, text: "Hi" }), /no other session 9/);
  assert.match(await first.call("message_session", { session: 1, text: "Hi" }), /no other session 1/);
  assert.equal(codex.opened, 0);

  await client.start({ text: "Something else" });
  await settle();
  assert.match(await first.call("message_session", { session: 3, text: "Hi" }), /no other session 3/);
});

test("a session hears about one it opened that fails or is stopped", async (t) => {
  const { client, start, claude, codex, log } = setup(t);
  await start("Find the fastest sort");
  const main = connection(claude, 0);
  claude.failure = codex.failure = new SetupError("Sign in again.");
  await main.call("open_session", { title: "Radix", message: "Radix" });
  await settle();
  assert((await log(1)).some((line) => line.includes("This session stopped without an answer. Claude Code: Sign in again. Codex: Sign in again.")));

  claude.failure = codex.failure = undefined;
  await main.call("open_session", { title: "Merge", message: "Merge" });
  await settle();
  await client.stop({ sessionId: 3 });
  await settle();
  assert((await log(1)).includes("board Claude Code: The user stopped this session."));
  assert.match(await main.call("message_session", { session: 3, text: "Go on" }), /the user stopped it/);
});

test("stopping a session stops what it opened, and a project can be stopped as a whole", async (t) => {
  const { client, start, claude, session } = setup(t, { installed: ["Claude Code"] });
  await start("One");
  await connection(claude, 0).call("open_session", { title: "Two", message: "Two" });
  await start("Three");
  await connection(claude, 0).say("");
  const before = claude.received.length;
  await client.stop({ sessionId: 1 });
  await settle();
  const states = async () => [(await session(1)).status, (await session(2)).status, (await session(3)).status];
  assert.deepEqual(await states(), ["stopped", "stopped", "working"]);
  await client.stop({ projectId: 1 });
  await settle();
  assert.deepEqual(await states(), ["stopped", "stopped", "stopped"]);
  assert.equal(claude.received.length, before);

  await client.reply({ sessionId: 1, text: "Go on" });
  await settle();
  assert.deepEqual(await states(), ["working", "stopped", "stopped"]);
});

test("a restart pauses sessions that were waiting for others", async (t) => {
  const { start, claude, store, providers, directory } = setup(t, { path: "board.sqlite", installed: ["Claude Code"] });
  await start("One");
  await connection(claude, 0).call("open_session", { title: "Two", message: "Two" });
  await settle();
  await connection(claude, 0).say("");
  const again = createHarness(store, providers, directory);
  t.after(() => again.close());
  const client = createRouterClient(again.router);
  for (const sessionId of [1, 2]) {
    assert((await client.messages({ sessionId })).some(({ text }) => text.startsWith("restarted while agents were working")));
  }
});

test("threads from before sessions are grouped into one project for each folder", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "harness-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "old.sqlite");
  const old = new DatabaseSync(path);
  old.exec(`CREATE TABLE threads (id INTEGER PRIMARY KEY, title TEXT NOT NULL, lead TEXT, folder TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT '{}', updatedAt TEXT NOT NULL);
    CREATE TABLE entries (id INTEGER PRIMARY KEY, threadId INTEGER NOT NULL, kind TEXT NOT NULL, author TEXT NOT NULL,
    text TEXT NOT NULL, createdAt TEXT NOT NULL);
    INSERT INTO threads (title, folder, state, updatedAt) VALUES
      ('A', '/work/app', '{"lead":"Codex","agents":{"Codex":{"cursor":2,"wake":false,"turns":1},"Codex 2":{"cursor":0}}}', '2026-01-02'),
      ('B', '/work/app', '{}', '2026-01-03'), ('C', '/work/lib', '{}', '2026-01-01');
    INSERT INTO entries (threadId, kind, author, text, createdAt) VALUES
      (1, 'chat', 'You', 'hi', '2026-01-01'), (1, 'chat', 'Codex', 'hello', '2026-01-02'), (2, 'chat', 'You', 'yo', '2026-01-03')`);
  old.close();
  for (const open of ["first", "again"]) {
    const store = openStore(path);
    assert.deepEqual(store.projects().map(({ id, name, folder }) => [id, name, folder]), [[1, "app", "/work/app"], [2, "lib", "/work/lib"]], open);
    assert.deepEqual(store.sessions().map(({ projectId, state }) => [projectId, state.answer]), [[1, "hello"], [1, null], [2, null]]);
    assert.deepEqual(Object.keys(store.session(1)!.state.agents), ["Codex"]);
    store.close();
  }
});

test("input is validated and unknown sessions and projects are rejected", async (t) => {
  const { client, start } = setup(t);
  await assert.rejects(client.start({ text: "  " }));
  await assert.rejects(client.reply({ sessionId: 9, text: "hello" }), /Session not found/);
  await assert.rejects(client.messages({ sessionId: 9 }), /Session not found/);
  await assert.rejects(client.usage({ projectId: 9 }), /Project not found/);
  await start("hello");
  const forged = { sessionId: 1, text: "hello", author: "Codex" };
  await assert.rejects(client.reply(forged));
});

test("sessions in one folder share a project, and a missing folder is refused", async (t) => {
  const { client, claude, directory } = setup(t);
  const { path } = await client.createFolder({ parent: directory, name: "my app" });
  const first = await client.start({ text: "Build it", folder: path });
  const second = await client.start({ text: "Test it", folder: `${path}/` });
  await settle();
  assert.equal(claude.cwd, path);
  assert.equal(first.projectId, second.projectId);
  assert.deepEqual((await client.overview()).projects.map(({ name, folder }) => [name, folder]), [["my app", path]]);

  rmSync(path, { recursive: true });
  await assert.rejects(client.start({ text: "More", folder: path }), /doesn’t exist/);
  assert.equal((await client.overview()).sessions.length, 2);
});

test("a session without a folder gets a new project named after the request", async (t) => {
  const { client, directory } = setup(t);
  const text = "Build a Café menu page, with prices and photos!";
  const first = join(realpathSync.native(directory), "build-a-cafe-menu-page-with-prices-and");
  const folder = async (text: string) => {
    const { projectId } = await client.start({ text });
    return (await client.overview()).projects.find(({ id }) => id === projectId)!.folder;
  };
  assert.equal(await folder(text), first);
  assert(existsSync(join(first, ".git")));
  assert.equal(await folder(text), `${first}-2`);
  assert.match(await folder("../../日本語"), /\/project$/);
  assert.match(await folder("x".repeat(300)), /\/x{40}$/);
});

test("agents can't be given the home folder, its parents or folders with credentials", async (t) => {
  const { client, directory } = setup(t);
  const link = join(directory, "innocent");
  symlinkSync(homedir(), link);
  for (const folder of ["/", "~", dirname(homedir()), "~/Library", "~/library/Preferences", link]) {
    await assert.rejects(client.start({ text: "hi", folder }), /inside your home folder|settings or credentials/);
  }
  await assert.rejects(client.start({ text: "hi", folder: "relative/path" }), /full path/);
  assert.deepEqual(await client.overview(), { projects: [], sessions: [] });
});

test("folders can be browsed and created, and names can't escape the parent", async (t) => {
  const { client, directory } = setup(t);
  mkdirSync(join(directory, "b"));
  mkdirSync(join(directory, "A"));
  mkdirSync(join(directory, ".hidden"));
  const listing = await client.listFolder({ path: directory });
  assert.equal(listing.path, realpathSync.native(directory));
  assert.deepEqual(listing.folders, ["A", "b", "research"]);
  assert.equal(listing.refusal, null);
  assert.notEqual((await client.listFolder({ path: "~" })).refusal, null);

  for (const name of ["../escape", "..", ".git", "a/b", " "]) {
    await assert.rejects(client.createFolder({ parent: directory, name }));
  }
  await assert.rejects(client.createFolder({ parent: directory, name: "b" }), /already exists/);
  await assert.rejects(client.createFolder({ parent: "~", name: "Library" }), /settings or credentials/);
  assert.equal(existsSync(join(directory, "..", "escape")), false);
});
