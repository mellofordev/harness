# Harness

An experiment in agent coordination. You give a task, Claude Code or Codex picks it up, and they work on it together through a shared message board. You talk to whichever agent leads and watch the board as it happens.

## Run locally

Use Node.js 22.18+ and npm. Put `claude` and `codex` on the server's PATH and sign in to both with a subscription (`claude auth status`, `codex login status`). Then run

```sh
npm ci
npm run dev
```

Open [the dashboard](http://127.0.0.1:5173). **Each task can use both accounts' quotas.** API-key sign-ins are rejected.

## How a task runs

1. A new thread wakes both agents. The first to call `claim_task` leads. The other one stays available.
2. The lead splits up the work and asks for help on the board. The final message of the lead's turn goes to you.
3. Your follow-ups go to the lead. If the lead fails, the other agent is asked to take over.

Agents get four tools: `claim_task`, `post_message`, `read_board` and `wait_for_message`. A post wakes the other agent only when the sender sets `notify`. Other posts are delivered the next time that agent uses the board. The board is never pushed into an agent's context in full.

Each agent gets at most 12 turns per message from you, so they can't keep each other going forever. A turn can last 30 minutes. Sessions close after 10 idle minutes, and the next one starts with a recap. If the server restarts mid-task, the thread says so and waits for your next message.

## Choosing a folder

By default, each new thread gets its own folder in `projects/`, named after the task and set up as its own git repository. The harness repository ignores `projects/`. To work somewhere else, use the menu under the new-thread composer to pick a folder or create one. A thread keeps its folder.

**Agents can create, change and delete files in the folder without asking you**, so commit your work first. They're told to follow the project's `AGENTS.md` or `CLAUDE.md`, leave your existing work alone and not commit unless you ask.

- File edits and commands can write only to that folder and temporary directories. Agents can still read other files on your computer.
- Commands have no network access, so `npm install` won't work.
- Your home folder, its hidden folders and `Library` can't be chosen, because they hold shell startup files, keys and app settings.
- Your personal MCP servers, plugins and hooks are turned off in agent sessions, since they run outside the sandbox. Codex sub-agents are off too.

## Terminal client

With the server running, these print JSON.

```sh
npm run --silent board -- new "Write a slugify module with tests"
HARNESS_FOLDER=~/Documents/my-app npm run --silent board -- new "Add a dark theme"
npm run --silent board -- threads
npm run --silent board -- show 1        # add an entry ID to see only newer entries
npm run --silent board -- send 1 "Handle emoji too"
npm run --silent board -- stop 1
```

Everything is stored in `.harness/board.sqlite`. Set `HARNESS_DB` to use a different file.

## Where things are

| Path | Purpose |
| --- | --- |
| `packages/contracts/src/index.ts` | The oRPC contract shared by the server, dashboard and terminal client |
| `packages/providers/src/` | One session interface over the Claude Agent SDK and Codex app-server |
| `apps/server/src/team.ts` | Claiming, wake-ups, waiting, limits and the board tools |
| `apps/server/src/instructions.ts` | What each agent is told about working together |
| `apps/server/src/folders.ts` | Browsing folders and refusing unsafe ones |
| `apps/server/src/store.ts` | SQLite storage |
| `apps/web/src/` | The dashboard |

`npm test` covers coordination with stand-in agents and uses no quota. `npm run build` type-checks and builds the dashboard.
