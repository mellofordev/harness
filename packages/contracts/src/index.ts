import { oc, type ContractRouterClient } from "@orpc/contract";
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

const thread = z.object({
  id: z.int().positive(),
  title: z.string(),
  lead: agentName.nullable(),
  folder: z.string(),
  updatedAt: z.iso.datetime(),
  agents: z.array(agentStatus),
});
export type Thread = z.infer<typeof thread>;

// chat:   the user's messages and the lead agent's answers
// board:  what agents say to each other
// step:   work an agent did, such as a command or an edit
// notice: lifecycle changes, read as "<author> <text>"
const entry = z.object({
  id: z.int().positive(),
  threadId: z.int().positive(),
  kind: z.enum(["chat", "board", "step", "notice"]),
  author: z.string(),
  text: z.string(),
  createdAt: z.iso.datetime(),
});
export type Entry = z.infer<typeof entry>;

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
  create: oc.input(z.strictObject({ text, folder: path.nullable().default(null) })).output(thread),
  send: oc.input(z.strictObject({ threadId, text })).output(entry),
  stop: oc.input(z.strictObject({ threadId })),
  entries: oc
    .input(z.strictObject({ threadId, after: z.int().nonnegative().default(0) }))
    .output(z.array(entry)),
  listFolder: oc.input(z.strictObject({ path })).output(folderListing),
  createFolder: oc.input(z.strictObject({ parent: path, name: folderName })).output(folderListing),
};
export type Client = ContractRouterClient<typeof contract>;
