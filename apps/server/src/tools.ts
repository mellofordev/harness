import { defineTool, type AgentTool } from "@harness/providers";
import { z } from "zod";
import type { Agent } from "./agent.ts";
import type { Session } from "./session.ts";

const post = z.string().trim().min(1).max(4000);
const after = z.int().nonnegative().optional().describe("Return messages after this number.");

// What an agent can do with its session's message board and the project's other sessions.
export function boardTools(agent: Agent, session: Session): AgentTool[] {
  const { name } = agent;
  const { board, projects } = session;
  const others = session.names.filter((other) => other !== name);
  return [
    defineTool({
      name: "post_message",
      description:
        "Post to this session's board: a plan, finding, result, failed attempt, objection or question. Everyone sees it, and it wakes the other agents unless you name one.",
      input: z.object({
        text: post,
        ...(others.length
          ? { to: z.enum(others).optional().describe("Wake only this agent. Use it when the message needs just them.") }
          : {}),
      }),
      run: async (input) => {
        const to = others.find((other) => "to" in input && other === input.to) ?? null;
        const stopped = to && session.stopped(to);
        if (stopped) return agent.withUnread(`Not posted. ${to} has stopped: ${stopped}`);
        board.change(({ add }) => void add({ kind: "board", author: name, text: input.text, to }, to ? [to] : others));
        session.settle();
        return agent.withUnread("Posted.");
      },
    }),
    defineTool({
      name: "answer",
      description:
        "Give this session's answer. One agent answers for everyone, so check the board first. If another session asked, the answer goes there too. Markdown is fine.",
      input: z.object({ text: z.string().trim().min(1).max(20_000) }),
      run: async ({ text }) => {
        const { answeredBy } = board.state;
        if (answeredBy && answeredBy !== name) {
          return agent.withUnread(`Not sent. ${answeredBy} already answered. If something is wrong or missing, post it to ${answeredBy} so they can correct it.`);
        }
        board.change(({ state, add }) => {
          add({ kind: "chat", author: name, text });
          state.owesAnswer = agent.missedRequest;
          state.answeredBy = state.owesAnswer ? null : name;
          state.closer = null;
        });
        const delivered = session.answered(name, text);
        return agent.withUnread(delivered ? "Answered, and sent to the session that asked." : "Answered.");
      },
    }),
    defineTool({
      name: "read_board",
      description: "Read this session's messages, oldest first. Without after, it starts with the latest checkpoint, which sums up older ones.",
      input: z.object({ after }),
      run: async ({ after }) => agent.withUnread(board.read(name, after) || "No earlier messages."),
    }),
    defineTool({
      name: "read_sessions",
      description:
        "See what the other sessions in this project are about, how far they are and what they found, in short form. Name a session to read all of its messages, oldest first.",
      input: z.object({ session: z.int().positive().optional(), after }),
      run: async (input) => agent.withUnread(projects.read(session.id, input)),
    }),
    defineTool({
      name: "message_session",
      description:
        "Send a message to another session in this project. It reaches the agents there even in the middle of their work. If that session had finished, this starts it again, and its answer comes back to you.",
      input: z.object({ session: z.int().positive(), text: post }),
      run: async ({ session: to, text }) => agent.withUnread(projects.message(session.id, name, to, text)),
    }),
    defineTool({
      name: "open_session",
      description:
        "Open another session in this project, with its own board and its own new agents. They know only what you write here and work at the same time as you. Their answer comes back to this board and wakes you.",
      input: z.object({
        title: z.string().trim().min(1).max(100).describe("A few words that tell the session apart."),
        message: post.describe("What to find out or do, what is already known, which files matter and what the answer has to contain."),
      }),
      run: async ({ title, message }) => agent.withUnread(projects.open(session.id, name, title, message)),
    }),
    defineTool({
      name: "wait_for_message",
      description: "Pause until another agent in this session writes or stops working, for up to 50 seconds.",
      input: z.object({}),
      run: async () => {
        await agent.wait();
        return agent.withUnread(
          session.othersBusy(agent)
            ? "Others are still working."
            : session.waiting
              ? "Nobody else here is working, but sessions you opened are. End your turn if you have nothing else to do; their answers will wake you."
              : "Nobody else is working.",
        );
      },
    }),
  ];
}
