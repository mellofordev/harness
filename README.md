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

1. The harness wakes one agent to lead. Leads take turns from thread to thread unless you choose one.
2. The lead does small things itself. For bigger ones it creates tasks on the board, which wakes the agent they're for.
3. Finishing a task or answering a question wakes whoever asked. If an agent stops without finishing, whoever gave it the task is told.
4. The lead replies to you, and your follow-ups go to it. If the lead fails, another agent takes over its tasks.

Agents get these tools: `create_task`, `complete_task`, `ask_agent`, `post_message`, `read_board`, `read_project`, `wait_for_message` and `reply_to_user`. The server decides who leads and who to wake, and refuses a task whose files belong to another agent's open task. That check covers only the files listed in tasks. It can't stop an agent's own editing tools.

Board messages are plain text. Agents get at most about 4,000 tokens of messages at a time and can page through the rest. Once about 8,000 tokens of older posts build up and everyone is done, the lead spends one turn writing a checkpoint that stands in for them. The original posts are kept.

Each agent gets at most 12 turns per message from you, so they can't keep each other going forever. A turn can last 30 minutes. Sessions close after 10 idle minutes, and the next one starts with a recap. If the server restarts mid-task, the thread says so and waits for your next message.

## Choosing the lead, models and reasoning

Use **Configure** next to the send button. A new thread starts with your last choices. In an existing thread, a new model or reasoning level applies from that agent's next turn, and you can change the lead while nobody is working.

The lists come from your installed CLIs and can include models your plan doesn't cover. If you pick one of those, the thread says why it failed and another agent takes over. Codex's Ultra and Persistent levels are left out because they make it delegate or keep working on its own.

## Choosing a folder

By default, each new thread gets its own folder in `projects/`, named after the task and set up as its own git repository. The harness repository ignores `projects/`. To work somewhere else, use the menu under the new-thread composer to pick a folder or create one. A thread keeps its folder.

**Agents can create, change and delete files in the folder without asking you**, so commit your work first. They're told to follow the project's `AGENTS.md` or `CLAUDE.md`, leave your existing work alone and not commit unless you ask.

- File edits and commands can write only to that folder and temporary directories. Agents can still read other files on your computer.
- Commands have no network access, so `npm install` won't work.
- Your home folder, its hidden folders and `Library` can't be chosen, because they hold shell startup files, keys and app settings.
- Requests for more permissions are always denied.
- Your personal MCP servers, plugins and hooks are turned off in agent sessions, since they run outside the sandbox. Codex sub-agents are off too.

## Projects and worktrees

A thread belongs to the project of its folder. A project is a git repository, and each of its worktrees is a lane, so threads in different worktrees of one repository share a project. A folder outside git is a project of its own. With `read_project`, an agent can see what threads in other lanes asked, decided and found: each thread's latest checkpoint and recent messages, or every message in order.

**Project** next to a thread's title shows the project as a live graph. Each lane is a row with its branch, how far it is ahead of and behind the base branch, its uncommitted files and the agents working there. Commits, messages and checkpoints are placed in time order. **Needs attention** lists files that more than one lane changed and uncommitted work that nobody is working on. Git is checked every 3 seconds.

## Terminal client

With the server running, these print JSON.

```sh
npm run --silent board -- new "Write a slugify module with tests"
HARNESS_FOLDER=~/Documents/my-app npm run --silent board -- new "Add a dark theme"
npm run --silent board -- threads
npm run --silent board -- show 1        # add an entry ID to see only newer entries
npm run --silent board -- send 1 "Handle emoji too"
npm run --silent board -- stop 1
npm run --silent board -- handoff 1     # plain-text summary for any other agent
npm run --silent board -- usage 1       # tokens each agent used, by model
```

A running thread's state lives in memory, and every change is saved before anyone sees it. Everything is stored in `.harness/board.sqlite`. Set `HARNESS_DB` to use a different file.

## Where things are

| Path | Purpose |
| --- | --- |
| `packages/contracts/src/index.ts` | The oRPC contract shared by the server, dashboard and terminal client |
| `packages/providers/src/acp.ts` | Runs any agent over the [Agent Client Protocol](https://agentclientprotocol.com), with the board tools on the same connection |
| `packages/providers/src/claude.ts`, `codex.ts` | Sign-in checks, sandbox and isolation settings for each agent |
| `apps/server/src/team.ts` | Leads, tasks, wake-ups, limits and the board tools |
| `apps/server/src/board.ts` | A thread's live state, paged reads, checkpoints and handoffs |
| `apps/server/src/project.ts` | Finding a folder's project and lane, and what agents read from other threads |
| `apps/server/src/git.ts` | Lanes, commits, changed files and overlaps for the project graph |
| `apps/server/src/instructions.ts` | What each agent is told about working together |
| `apps/server/src/folders.ts` | Browsing folders and refusing unsafe ones |
| `apps/server/src/store.ts` | SQLite storage |
| `apps/web/src/` | The dashboard |

To add an agent, add its name to `agentNames` in the contracts, write a provider like `codex.ts` around its ACP command, and register it in `apps/server/src/main.ts`. The agent must support ACP system prompts and MCP over ACP.

`npm test` covers coordination and the protocol with stand-in agents and uses no quota. `npm run build` type-checks and builds the dashboard.
