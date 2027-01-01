import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { openAcp, type Adapter } from "../src/acp.ts";
import { defineTool, type AgentEvent } from "../src/index.ts";

const adapter = (script = ""): Adapter => ({
  name: "Scripted",
  script: fileURLToPath(new URL("scripted-agent.ts", import.meta.url)),
  env: { SCRIPT: script },
  mode: "careful",
});

async function open(t: TestContext, script = "") {
  const controller = new AbortController();
  t.after(() => controller.abort());
  const session = await openAcp(
    adapter(script),
    {
      cwd: process.cwd(),
      instructions: "Work together.",
      signal: controller.signal,
      tools: [
        defineTool({
          name: "echo",
          description: "Echo",
          input: z.object({ text: z.string() }),
          run: async ({ text }) => `echo ${text}`,
        }),
      ],
    },
  );
  const events = session.events[Symbol.asyncIterator]();
  return {
    session,
    async turn(text: string) {
      await session.send(text);
      const seen: AgentEvent[] = [];
      for (;;) {
        const { value, done } = await events.next();
        if (done) return seen;
        seen.push(value);
        if (value.type === "turn.ended" || value.type === "error") return seen;
      }
    },
  };
}

test("a turn reports steps, runs board tools and returns the last message", async (t) => {
  const { turn } = await open(t);
  const events = await turn("work");
  assert.deepEqual(events.slice(0, -1), [
    { type: "step", text: "Looking around" },
    { type: "step", text: "Second thought" },
    { type: "step", text: "Edited src/a.ts" },
  ]);
  const last = events.at(-1)!;
  assert(last.type === "turn.ended" && last.outcome === "completed");
  assert.match(last.text, /echo hi[\s\S]*append[\s\S]*Work together\.[\s\S]*careful/);
});

test("a turn reports how full the context is", async (t) => {
  const { turn } = await open(t);
  assert.deepEqual((await turn("fill"))[0], { type: "context", used: 150, size: 200 });
});

test("a turn reports its token usage, by model when the agent gives a breakdown", async (t) => {
  const { turn } = await open(t);
  const none = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 };
  assert.deepEqual((await turn("usage"))[0], {
    type: "usage",
    models: [{ model: null, tokens: { ...none, input: 3, output: 5, cacheRead: 10, reasoning: 2 } }],
  });
  assert.deepEqual((await turn("quota"))[0], {
    type: "usage",
    models: [
      { model: "big", tokens: { ...none, input: 3, output: 5, cacheRead: 10, cacheWrite: 4 } },
      { model: "small", tokens: { ...none, input: 1, output: 1, cacheWrite: 2 } },
    ],
  });
  assert.equal((await turn("refuse")).some((event) => event.type === "usage"), false);
});

test("permission requests are rejected and the turn carries on", async (t) => {
  const { turn } = await open(t);
  assert.deepEqual(await turn("escalate"), [
    { type: "turn.ended", outcome: "completed", text: "Did it another way" },
  ]);
});

test("questions for the user are declined", async (t) => {
  const { turn } = await open(t);
  assert.deepEqual(await turn("ask"), [{ type: "turn.ended", outcome: "completed", text: "decline" }]);
});

test("an interrupt ends the turn and the session stays usable", async (t) => {
  const { session, turn } = await open(t);
  const waiting = turn("wait");
  await new Promise((resolve) => setTimeout(resolve, 100));
  await session.interrupt();
  assert.deepEqual(await waiting, [{ type: "turn.ended", outcome: "interrupted", text: "" }]);
  assert.equal((await turn("ask")).length, 1);
});

test("an early stop is an error", async (t) => {
  const { turn } = await open(t);
  assert.deepEqual(await turn("refuse"), [{ type: "error", message: "Scripted stopped early (refusal)." }]);
});

test("a crash is reported", async (t) => {
  t.mock.method(console, "error", () => {});
  const { turn } = await open(t);
  const events = await turn("crash");
  assert(events.length === 0 || events[0]!.type === "error");
});

test("an agent that can't use the board is refused", async (t) => {
  await assert.rejects(open(t, "no-board"), /can't use the message board/);
});

test("a message can join a running turn, and isn't taken when none is running", async (t) => {
  const { session, turn } = await open(t);
  assert.equal(await session.steer!("too early"), false);
  const running = turn("listen");
  while (!(await session.steer!("look here"))) await new Promise((resolve) => setTimeout(resolve, 10));
  const last = (await running).at(-1)!;
  assert(last.type === "turn.ended");
  assert.match(last.text, /^look here .*promptRequired/);
  assert.equal((await open(t, "no-steering")).session.steer, undefined);
});
