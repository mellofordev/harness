# Harness architecture and first project benchmark

**Question** — Given the same project and deadline, does allowing Claude Code and Codex to coordinate improve the submitted software? Compare both solo runs with a simple review pass and the current board. The numbered markers identify places where the benchmark needs more control.

## Current architecture

```mermaid
flowchart TB
    WEB["React dashboard<br/>Vite on 5173"] <--> API["Node server · oRPC on 4317<br/>Create thread and pick folder"]
    CLI["Terminal client<br/>board commands"] <--> API
    API <--> TEAM["① Team per thread<br/>Lead can change on failure"]
    TEAM <--> BOARD["Shared board<br/>Tasks, posts and wake-ups"]
    BOARD <--> DB[("SQLite<br/>History and state")]
    TEAM <--> ACP["② ACP adapters and board tools<br/>Logs omit tool status"]
    ACP <--> CLAUDE["Claude Code"]
    ACP <--> CODEX["Codex"]
    CLAUDE --> DIR["③ One shared project folder<br/>File claims are advisory"]
    CODEX --> DIR
    BOARD -.-> REPLY["④ Lead reply<br/>No external grading"]
    classDef risk fill:#fff1d9,stroke:#be741b,color:#633804
    classDef core fill:#e2efff,stroke:#4677b8,color:#183864
    classDef file fill:#dcf5ec,stroke:#329477,color:#114c40
    class TEAM,ACP,DIR,REPLY risk
    class WEB,CLI,API,BOARD core
    class CLAUDE,CODEX,DB file
```

Both clients use the same server. The dashboard subscribes to updates through `watch`. The CLI requests snapshots. Each thread has its own in-memory team and board. The server commits entries and state to SQLite before it publishes changes. On restart an interrupted thread pauses until the user sends another message.

Only the lead wakes initially. It can work alone, ask a question or delegate a task. A reply or task completion wakes the requester. The agents use separate sessions and share messages and files. Agent Client Protocol (ACP) carries session traffic and the board tools. The lead's chat reply travels back through the board and server. A reply may be an interim update.

## Four changes before scoring

| Marker | What can distort the result | Minimum change |
|---|---|---|
| ① Team | Default leadership rotates by thread ID. A failed lead can be replaced. Choosing a lead alone does not enforce solo work. | Add a benchmark policy with allowed agents, lead, roles and one deadline for the whole run. Reject unauthorized delegation and unexpected substitution. Record who actually worked. |
| ② Providers | Both successful and failed tool calls can appear as “Ran …”. Step text is truncated. An attempt gives no proof of a passing test. | Save structured events with agent, timestamps, tool status, exit code when available, model and effort. Record unavailable usage as unknown. Keep raw results separate from chat. |
| ③ Files | Ownership only checks paths declared on open tasks. Two agents can still edit the same file. Reusing a folder leaks changes between attempts. | Use a clean copy of a fixed starter revision per attempt, fresh sessions and a new thread. Preserve shared editing within the board run. Save the final tree including new files and monitor overlapping writes. |
| ④ Outcome | Closing a task, replying or reaching idle does not establish correctness. | Stop on a defined terminal event or deadline. Freeze the submission. Run evaluator-owned tests independently and save the results, even for incomplete attempts. |

**Implementation map** — [RPC and thread creation](../apps/server/src/harness.ts), [lead selection, task checks and failover](../apps/server/src/team.ts), [board](../apps/server/src/board.ts), [persistence](../apps/server/src/store.ts), [ACP events](../packages/providers/src/acp.ts) and [contract](../packages/contracts/src/index.ts). The existing create RPC accepts folder, lead and model choices. A runner can reuse it after adding the policy and completion signal. The current [CLI](../apps/server/src/cli.ts) only supplies text and folder on creation.

## Proposed experiment

```mermaid
flowchart TB
    SPEC["One project brief<br/>Fixed starter revision and deadline"]
    SPEC --> RUN["Runner · 3 randomized rounds<br/>Fresh copy and thread per attempt"]
    RUN --> SINGLE["A and B · Solo<br/>Claude or Codex"]
    RUN --> REVIEW["C · Fixed review<br/>Claude builds, Codex reviews"]
    RUN --> TEAM["D · Shared board<br/>Claude leads and can delegate"]
    SINGLE --> SNAP["Freeze each submission<br/>Save files, timing and events"]
    REVIEW --> SNAP
    TEAM --> SNAP
    SNAP --> JUDGE["Independent grader<br/>Same hidden tests on each copy"]
    JUDGE --> RESULT["12 recorded attempts<br/>Correctness, time and agent usage"]
    classDef control fill:#e2efff,stroke:#4677b8,color:#183864
    classDef mode fill:#f2ebff,stroke:#9471c6,color:#472677
    classDef grade fill:#dcf5ec,stroke:#329477,color:#114c40
    class SPEC,RUN,SNAP control
    class SINGLE,REVIEW,TEAM mode
    class JUDGE,RESULT grade
```

### One project to give every configuration

Use a tiny offline Node.js 22 project. Provide the same module stub, one public example and a test command. Keep the evaluator and its cases out of the agent environment. Copy this brief unchanged to every attempt.

> Build a persistent local job queue using only Node.js built-ins. Export a synchronous function `apply(path, event)` from `queue.mjs`. Store state as JSON at the given path. A missing file means an empty queue. Return a job ID on success or null when no operation applies. IDs are unique nonempty strings. Times are nondecreasing integer milliseconds. Support these events.
>
> - `{op:"add", id}` enqueues a new job. Ignore duplicates, including completed and permanently failed jobs.
> - `{op:"take", now}` claims the earliest enqueued eligible job. Skip delayed jobs. Increment the attempt count and keep the job in progress until it is finished or failed.
> - `{op:"fail", id, now}` releases an in-progress job. After the first and second failures, retry at or after 100 and 200 ms respectively, retaining original queue order. The third failure retires the job permanently.
> - `{op:"finish", id}` completes an in-progress job. Ignore invalid transitions. Preserve state across process restarts, including in-progress jobs. There is only one caller at a time.
>
> Include tests runnable with `node --test`. No external dependencies or network access.

Public example — add A, add B, take at 0 returns A, fail A at 0, take at 50 returns B, take at 100 returns A.

### Run protocol

1. Prepare the starter and external grader first. Confirm a reference solution passes and faulty variants fail, including an off-by-one retry and a lost in-progress state. Confirm each adapter can edit a file and run a local test in its sandbox.
2. Pin the same model and effort for each provider across configurations. Record CLI versions, environment, starter revision and prompt hash. Use a proposed 20-minute wall-clock cap per attempt, including review and fixes. Use the same tooling and no human hints. Run attempts sequentially in a recorded random order within each round.
3. Run A with Claude alone and B with Codex alone. In C, save Claude's first submission, give Codex one read-only review, then allow Claude one repair pass. In D, Claude leads with normal board delegation. Preserve a D run where it chooses to work alone. Record the choice. Disable unplanned failover across all four modes. Compare C with D to see whether the flexible board adds value beyond a fixed review.
4. Finish when the required phases end, all agents have stopped working and no tasks, questions or final reply remain outstanding. At the deadline cancel the run, stop remaining writers and label it timed out. Preserve errors and unfinished attempts. Never infer completion from the first chat reply.
5. Grade the frozen project in a fresh environment. Check FIFO and skipping delayed jobs, duplicate IDs, exact retry boundaries, third failure, invalid transitions and cross-process persistence. Score each group once. Report groups passed out of six and count full on-time passes out of three for each configuration. Keep grader failures separate from submission failures.
6. Report elapsed time, combined agent work time, actual participation, interventions and usage if exposed. Equal elapsed time can allow two agents to use more compute. Do not claim cost efficiency from wall time. Compare C before and after review using the same grader after the run.

This pilot checks the evaluation setup and one workload. If every configuration passes, increase difficulty before expanding. If D improves on both solo runs but ties C, prefer the simpler review procedure for this project. Repeat on different projects and reverse the lead before making general claims.
