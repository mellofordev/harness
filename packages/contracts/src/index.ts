import { eventIterator, oc, type ContractRouterClient } from "@orpc/contract";
import { z } from "zod";

export const agentNames = ["Claude Code", "Codex"] as const;
const agentName = z.enum(agentNames);
export type AgentName = z.infer<typeof agentName>;

const agentStatus = z.object({
  name: agentName,
  state: z.enum(["idle", "starting", "working", "waiting", "error"]),
  error: z.string().optional(),
  // How full the agent's context window is, from 0 to 1. Missing while it isn't connected.
  context: z.number().optional(),
});
export type AgentStatus = z.infer<typeof agentStatus>;

// A folder and the sessions that work in it.
const project = z.object({
  id: z.int().positive(),
  name: z.string(),
  folder: z.string(),
  updatedAt: z.iso.datetime(),
});
export type Project = z.infer<typeof project>;

// A request and the message board where agents work on it.
const session = z.object({
  id: z.int().positive(),
  projectId: z.int().positive(),
  title: z.string(),
  // The start of the request, and who wrote it.
  text: z.string(),
  author: z.string(),
  // The session whose agent opened it, or null when the user did.
  openedFrom: z.int().positive().nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  // waiting: nobody works here until sessions opened from this one have answered
  status: z.enum(["working", "waiting", "answered", "stopped"]),
  agents: z.array(agentStatus),
  answer: z.string().nullable(),
  replies: z.int().nonnegative(),
});
export type Session = z.infer<typeof session>;

// chat:       requests, whatever else the user writes and the agents' answers
// board:      what agents say to each other
// step:       work an agent did, such as a command or an edit
// notice:     lifecycle changes, read as "<author> <text>"
// checkpoint: a summary that stands in for older messages
const message = z.object({
  id: z.int().positive(),
  sessionId: z.int().positive(),
  kind: z.enum(["chat", "board", "step", "notice", "checkpoint"]),
  author: z.string(),
  text: z.string(),
  to: z.string().nullable(),
  // Where a message from another session came from.
  fromSession: z.int().positive().nullable(),
  createdAt: z.iso.datetime(),
});
export type Message = z.infer<typeof message>;

// Input leaves out cache reads and writes. Reasoning is part of output.
const usageRow = z.object({
  sessionId: z.int().positive(),
  agent: z.string(),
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

const overview = z.object({ projects: z.array(project), sessions: z.array(session) });
export type Overview = z.infer<typeof overview>;
const change = z.object({ overview: overview.nullable(), messages: z.array(message) });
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
const id = z.int().positive();
const after = z.int().nonnegative().default(0);

export const contract = {
  overview: oc.output(overview),
  // Starts a session in the project of this folder, or in a new project without one.
  start: oc.input(z.strictObject({ text, folder: path.nullable().default(null) })).output(session),
  // Sessions opened from this one that are still working see the message too.
  reply: oc.input(z.strictObject({ sessionId: id, text })).output(message),
  // Stops one session and those opened from it, or everything in a project.
  stop: oc.input(z.union([z.strictObject({ sessionId: id }), z.strictObject({ projectId: id })])),
  messages: oc.input(z.strictObject({ sessionId: id, after })).output(z.array(message)),
  // Sends the current state first, then only what changes. The overview is null when it is the same.
  // An empty change every few seconds shows that the connection still works.
  watch: oc.input(z.strictObject({ sessionId: id.nullable(), after })).output(eventIterator(change)),
  usage: oc.input(z.strictObject({ projectId: id })).output(z.array(usageRow)),
  listFolder: oc.input(z.strictObject({ path })).output(folderListing),
  createFolder: oc.input(z.strictObject({ parent: path, name: folderName })).output(folderListing),
};
export type Client = ContractRouterClient<typeof contract>;
