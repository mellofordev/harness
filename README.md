# Harness

An experiment in agents from different harnesses working together. You start a session with the outcome you want. Your Claude Code and Codex work on it as equals, talk it through on a shared message board and give you one answer. They can open more sessions for separate lines of work.

## Run locally

Use Node.js 22.18+ and npm. Put `claude` and `codex` on the server's PATH and sign in with a subscription (`claude auth status`, `codex login status`). One of them is enough. Then run

```sh
npm ci
npm run dev
```

Open [the dashboard](http://localhost:5173). **Each message wakes every agent, and they can open sessions with more agents, so it can use a lot of both accounts' quotas.** API-key sign-ins are rejected.

There is nothing to configure. Harness finds the agents that are installed, and each uses the model and effort from its own settings (`~/.claude/settings.json`, `~/.codex/config.toml`) and its own web search.

## Sessions and projects

A **session** is one request and the message board where the agents work on it. The conversation with you is in the middle and the board is on the side. A **project** is a folder and the sessions that work in it.

- Each session has an isolated board and its own Claude Code and Codex.
- Agents open more sessions with `open_session` when a line of work deserves its own board, such as a different approach, an experiment or an independent check. The answer comes back to the board of the agent that opened it and wakes that agent. In the sidebar, these sessions are listed under the one they came from.
- What you write in a session reaches its agents and the sessions opened from it that are still working, in the middle of their turns. The session you wrote in answers; the others only adjust. Use it to change direction or ask how it's going.
- Sessions in a project know each other in short form. `read_sessions` shows what every other session is about and its answer, or the latest checkpoint and messages while it's working. `message_session` reaches another session directly, and a finished one starts again.
- Stopping a session also stops those opened from it. They stay stopped until you write in them.

## How a session works

1. Your message wakes every agent. Nobody leads and there is no plan to fill in. They sort it out on the board.
2. What an agent posts with `post_message` wakes the others, or only one if it names it. An agent that's already working gets it in the middle of its turn.
3. One agent answers with `answer`. Only that agent can correct the answer, so the others post what's wrong to it.
4. If everyone stops and nobody has answered, the harness asks the last agent that posted to answer with what the board has.
5. If an agent can't start or stops with an error, the board says why and the others carry on. It's tried again on your next message.

Agents have `post_message`, `answer`, `read_board`, `read_sessions`, `message_session`, `open_session` and `wait_for_message`.

**Compaction.** When an agent's context is more than 60% full, or holds over 200,000 tokens, it writes notes for itself before its next turn and carries on in a new connection with the board's recap and those notes. The agent icons on the board show how full each context is. A single long turn can still fill it; then the agent's own CLI compacts it. Boards are compacted separately: once about 8,000 tokens of older messages build up and everyone is done, an agent writes a checkpoint that stands in for them. The original messages are kept.

Agents get at most about 4,000 tokens of messages at a time and can page through the rest. If a turn ends before the agent shows it has read a message, it's delivered again, so an agent may sometimes see one twice.

**Limits.** To keep agents from waking each other forever, each gets at most 12 turns in a session per message from you, and one of them still gets a last turn to answer. Agents can have six sessions of their own working at once and open twelve between your messages. A turn can last 30 minutes. Connections close after 10 idle minutes, and the next one starts with a recap. If the server restarts while agents work, the session says so and waits for your next message.

## Folders and safety

A new session gets its own folder in `projects/`, named after the request and set up as its own git repository. The harness repository ignores `projects/`. To work in an existing folder, pick it under the message box. Sessions in the same folder share a project.

**Agents can create, change and delete files in the folder without asking you**, so commit your work first. They're told to follow the project's `AGENTS.md` or `CLAUDE.md`, leave your existing work alone and not commit unless you ask.

- File edits and commands can write only to that folder and temporary directories. Agents can still read other files on your computer.
- Commands have no network access, so `npm install` won't work. Web search doesn't change that.
- Web pages can contain hidden instructions. Agents are told to ignore them and to keep private information out of searches, but nothing enforces that, and they can read other files on your computer. Don't use it for private work you couldn't share.
- Your home folder, its hidden folders and `Library` can't be chosen, because they hold shell startup files, keys and app settings.
- Requests for more permissions are always denied.
- Your personal MCP servers, plugins and hooks are turned off in agent sessions, since they run outside the sandbox. Codex sub-agents are off too.


## Terminal client

With the server running, these print JSON.

```sh
npm run --silent board -- new "How do prime gaps grow below a billion?"
HARNESS_FOLDER=~/Documents/my-app npm run --silent board -- new "Add a dark theme"
npm run --silent board -- list
npm run --silent board -- show 1        # session 1; add a message ID to see only newer ones
npm run --silent board -- reply 1 "Plot them too"
npm run --silent board -- stop 1
npm run --silent board -- usage 1       # tokens used in project 1, by session, agent and model
```

A running session's state lives in memory, and every change is saved before anyone sees it. Everything is stored in `.harness/board.sqlite`. Set `HARNESS_DB` to use a different file.

## Where things are

| Path | Purpose |
| --- | --- |
| `packages/contracts/src/index.ts` | The oRPC contract shared by the server, dashboard and terminal client |
| `packages/providers/src/acp.ts` | Runs any agent over the [Agent Client Protocol](https://agentclientprotocol.com), with the board tools on the same connection |
| `packages/providers/src/claude.ts`, `codex.ts` | Sign-in checks, sandbox and isolation settings for each agent |
| `packages/providers/src/discovery.ts` | Finding agent CLIs on PATH |
| `apps/server/src/project.ts` | Starting sessions, and what passes between those in a project |
| `apps/server/src/session.ts` | One session: who to wake, answers and checkpoints |
| `apps/server/src/agent.ts` | One agent's connection, turns, mid-turn messages and compaction |
| `apps/server/src/tools.ts`, `instructions.ts` | The tools agents get and what they're told about working together |
| `apps/server/src/board.ts` | A session's live state, paged reads, recaps and checkpoints |
| `apps/server/src/summaries.ts` | Writing checkpoints in a short-lived connection |
| `apps/server/src/folders.ts` | Browsing folders and refusing unsafe ones |
| `apps/server/src/store.ts` | SQLite storage |
| `apps/web/src/` | The dashboard |

To add an agent, add its name to `agentNames` in the contracts and its command to `discovery.ts`, write a provider like `codex.ts` around its ACP command, and register it in `apps/server/src/main.ts`. The agent must support ACP system prompts and MCP over ACP.

`npm test` covers coordination and the protocol with stand-in agents and uses no quota. `npm run build` type-checks and builds the dashboard.
