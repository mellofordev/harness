import { eventIterator, oc, type ContractRouterClient } from "@orpc/contract";
import { z } from "zod";

export const agentNames = ["Claude Code", "Codex"] as const;
const agentName = z.enum(agentNames);
export type AgentName = z.infer<typeof agentName>;

const agentStatus = z.object({
  name: agentName,
  state: z.enum(["idle", "starting", "working", "waiting", "error"]),
  error: z.string().optional(),
});
export type AgentStatus = z.infer<typeof agentStatus>;

const harness = z.object({ name: z.string(), command: z.string().nullable(), supported: z.boolean() });
export type Harness = z.infer<typeof harness>;

const choice = z.strictObject({
  model: z.string().min(1).max(200),
  effort: z.string().min(1).max(100).nullable(),
});
export type Choice = z.infer<typeof choice>;
const choices = z.partialRecord(agentName, choice);
export type Choices = z.infer<typeof choices>;

const option = z.object({ value: z.string(), name: z.string() });
// The model and effort are the ones an agent uses when nothing was chosen.
const agentOptions = z.object({
  model: z.string().nullable(),
  models: z.array(option),
  effort: z.string().nullable(),
  efforts: z.array(option),
});
export type AgentOptions = z.infer<typeof agentOptions>;

const task = z.object({
  id: z.int().positive(),
  title: z.string(),
  owner: agentName,
  from: agentName,
  files: z.array(z.string()),
  done: z.boolean(),
});
export type Task = z.infer<typeof task>;

// A git repository, shared by all of its worktrees. A folder outside git is a project of its own.
const project = z.object({ id: z.int().positive(), root: z.string(), name: z.string() });
export type Project = z.infer<typeof project>;

// One agent session working in a lane (a worktree) of a project.
const session = z.object({
  id: z.int().positive(),
  projectId: z.int().positive(),
  lane: z.string(),
  agent: z.string(),
  source: z.enum(["harness", "mcp"]),
  threadId: z.int().positive().nullable(),
  startedAt: z.iso.datetime(),
  endedAt: z.iso.datetime().nullable(),
});
export type Session = z.infer<typeof session>;

// A worktree, or the base branch when no worktree has it checked out (path is null then).
const gitLane = z.object({
  path: z.string().nullable(),
  branch: z.string().nullable(),
  head: z.string(),
  base: z.boolean(),
  // The commit on another lane where this lane's own commits begin.
  fork: z.string().nullable(),
  // Uncommitted files.
  changed: z.array(z.string()),
  // Files changed since the base branch, committed or not.
  touched: z.array(z.string()),
  ahead: z.int().nonnegative(),
  behind: z.int().nonnegative(),
});
export type GitLane = z.infer<typeof gitLane>;

const gitCommit = z.object({
  sha: z.string(),
  parents: z.array(z.string()),
  subject: z.string(),
  author: z.string(),
  date: z.iso.datetime({ offset: true }),
  lane: z.int().nonnegative(),
});
export type GitCommit = z.infer<typeof gitCommit>;

const git = z.object({
  base: z.string().nullable(),
  lanes: z.array(gitLane),
  commits: z.array(gitCommit),
  // Files that more than one lane has changed.
  overlaps: z.array(z.object({ file: z.string(), lanes: z.array(z.int().nonnegative()) })),
});
export type Git = z.infer<typeof git>;

// mode:       team lets the lead delegate; solo keeps the work with the lead
// wake:       who a message from the user wakes
// turnBudget: turns each agent may take per message from the user
const settings = z.strictObject({
  mode: z.enum(["team", "solo"]),
  wake: z.enum(["lead", "everyone"]),
  turnBudget: z.int().min(1).max(50),
});
export type Settings = z.infer<typeof settings>;
export const defaultSettings: Settings = { mode: "team", wake: "lead", turnBudget: 12 };

const thread = z.object({
  id: z.int().positive(),
  title: z.string(),
  lead: agentName.nullable(),
  folder: z.string(),
  projectId: z.int().positive().nullable(),
  lane: z.string().nullable(),
  updatedAt: z.iso.datetime(),
  agents: z.array(agentStatus),
  tasks: z.array(task),
  choices,
  settings,
  // Set for a session in another tool, such as T3 Code, that joined the board over MCP.
  external: z.string().nullable(),
});
export type Thread = z.infer<typeof thread>;

// chat:       the user's messages and the lead agent's answers
// board:      what agents say to each other, in plain text
// step:       work an agent did, such as a command or an edit
// notice:     lifecycle changes, read as "<author> <text>"
// checkpoint: a summary that stands in for older board posts
const entry = z.object({
  id: z.int().positive(),
  threadId: z.int().positive(),
  kind: z.enum(["chat", "board", "step", "notice", "checkpoint"]),
  author: z.string(),
  text: z.string(),
  to: agentName.nullable(),
  task: z.object({ id: z.int().positive(), done: z.boolean() }).nullable(),
  sessionId: z.int().positive().nullable(),
  fromThread: z.int().positive().nullable(),
  createdAt: z.iso.datetime(),
});
export type Entry = z.infer<typeof entry>;

// Input leaves out cache reads and writes. Reasoning is part of output.
const usageRow = z.object({
  agent: agentName,
  model: z.string().nullable(),
  purpose: z.enum(["turn", "checkpoint"]),
  requests: z.int().nonnegative(),
  input: z.int().nonnegative(),
  output: z.int().nonnegative(),
  cacheRead: z.int().nonnegative(),
  cacheWrite: z.int().nonnegative(),
  reasoning: z.int().nonnegative(),
});
export type UsageRow = z.infer<typeof usageRow>;
const projectUsageRow = usageRow.extend({ threadId: z.int().positive() });
export type ProjectUsageRow = z.infer<typeof projectUsageRow>;

const projectView = z.object({
  project,
  git: git.nullable(),
  sessions: z.array(session),
  entries: z.array(entry),
});
export type ProjectView = z.infer<typeof projectView>;

const change = z.object({
  threads: z.array(thread).nullable(),
  entries: z.array(entry),
});
export type Change = z.infer<typeof change>;

const folderListing = z.object({
  path: z.string(),
  parent: z.string().nullable(),
  folders: z.array(z.string()),
  refusal: z.string().nullable(),
});
export type FolderListing = z.infer<typeof folderListing>;

const path = z.string().trim().min(1).max(4096);
const folderName = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[^./\\\0][^/\\\0]*$/, "Use a name without slashes or a leading dot.");
const text = z.string().trim().min(1).max(20_000);
const threadId = z.int().positive();

export const contract = {
  threads: oc.output(z.array(thread)),
  create: oc
    .input(
      z.strictObject({
        text,
        folder: path.nullable().default(null),
        lead: agentName.nullable().default(null),
        choices: choices.default({}),
      }),
    )
    .output(thread),
  configure: oc.input(
    z.strictObject({ threadId, lead: agentName.optional(), choices: choices.optional(), settings: settings.partial().optional() }),
  ),
  rerun: oc.input(z.strictObject({ threadId })),
  options: oc.input(z.strictObject({ agent: agentName })).output(agentOptions),
  send: oc.input(z.strictObject({ threadId, text })).output(entry),
  stop: oc.input(z.strictObject({ threadId })),
  entries: oc
    .input(z.strictObject({ threadId, after: z.int().nonnegative().default(0) }))
    .output(z.array(entry)),
  // Sends the current state first, then only what changes. Threads are null when they are the same.
  // An empty change every few seconds shows that the connection still works.
  watch: oc
    .input(z.strictObject({ threadId: threadId.nullable(), after: z.int().nonnegative().default(0) }))
    .output(eventIterator(change)),
  handoff: oc.input(z.strictObject({ threadId })).output(z.string()),
  usage: oc.input(z.strictObject({ threadId })).output(z.array(usageRow)),
  projects: oc.output(z.array(project)),
  harnesses: oc.output(z.array(harness)),
  projectUsage: oc.input(z.strictObject({ projectId: z.int().positive() })).output(z.array(projectUsageRow)),
  // For sessions in other tools that join a project's board through the MCP server.
  join: oc
    .input(z.strictObject({ folder: path, agent: z.string().trim().min(1).max(60) }))
    .output(z.object({ threadId, projectId: z.int().positive(), lane: z.string() })),
  leave: oc.input(z.strictObject({ threadId })),
  brief: oc.input(z.strictObject({ threadId })).output(z.string()),
  post: oc.input(z.strictObject({ threadId, text: z.string().trim().min(1).max(4000) })).output(z.string()),
  ask: oc
    .input(z.strictObject({ threadId, to: threadId, text: z.string().trim().min(1).max(4000) }))
    .output(z.string()),
  inbox: oc.input(z.strictObject({ threadId })).output(z.string()),
  read: oc.input(z.strictObject({ threadId, after: z.int().nonnegative().optional() })).output(z.string()),
  // Sends the project's git state, sessions and recent messages, then again whenever they change.
  // Null means nothing changed and only shows that the connection still works.
  watchProject: oc
    .input(z.strictObject({ projectId: z.int().positive() }))
    .output(eventIterator(projectView.nullable())),
  sessions: oc.input(z.strictObject({ projectId: z.int().positive() })).output(z.array(session)),
  // Everything said in the project's threads except steps, oldest first.
  projectEntries: oc
    .input(z.strictObject({ projectId: z.int().positive(), after: z.int().nonnegative().default(0) }))
    .output(z.array(entry)),
  listFolder: oc.input(z.strictObject({ path })).output(folderListing),
  createFolder: oc.input(z.strictObject({ parent: path, name: folderName })).output(folderListing),
};
export type Client = ContractRouterClient<typeof contract>;
