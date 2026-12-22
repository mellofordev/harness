import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import type { Git, GitCommit, GitLane } from "@harness/contracts";

const commitLimit = 150;
const fileLimit = 200;
const cacheLifetime = 2_000;

function git(cwd: string, args: string[]) {
  return new Promise<string>((resolve, reject) => {
    execFile("git", args, { cwd, timeout: 5_000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout) =>
      error ? reject(error) : resolve(stdout),
    );
  });
}
const attempt = (cwd: string, args: string[]) => git(cwd, args).catch(() => "");

type Worktree = { path: string; head: string; branch: string | null };

function parseWorktrees(text: string): Worktree[] {
  return text
    .split("\n\n")
    .map((block) => {
      const fields = new Map(block.split("\n").map((line) => [line.split(" ")[0]!, line.slice(line.indexOf(" ") + 1)]));
      if (!fields.has("worktree") || !fields.has("HEAD") || fields.has("bare") || fields.has("prunable")) return null;
      const branch = fields.get("branch")?.replace(/^refs\/heads\//, "") ?? null;
      return { path: fields.get("worktree")!, head: fields.get("HEAD")!, branch };
    })
    .filter((worktree): worktree is Worktree => worktree !== null && existsSync(worktree.path));
}

// Uncommitted files from `git status --porcelain -z`, where renames and copies carry their old path next.
function parseStatus(text: string) {
  const files: string[] = [];
  const parts = text.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (part.length < 4) continue;
    files.push(part.slice(3));
    if (part[0] === "R" || part[0] === "C") i++;
  }
  return files;
}

// The branch other lanes are compared with: the remote's default, then main or master, preferring a
// local branch and falling back to the remote one. Returns the name to show and the commit it points to.
async function baseBranch(root: string, worktrees: Worktree[]) {
  const resolve = async (ref: string) => (await attempt(root, ["rev-parse", "--verify", "--quiet", ref])).trim();
  const remote = (await attempt(root, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])).trim().replace(/^origin\//, "");
  for (const name of [remote, "main", "master"].filter(Boolean)) {
    const local = await resolve(`refs/heads/${name}`);
    if (local) return { name, head: local };
    const tracked = await resolve(`refs/remotes/origin/${name}`);
    if (tracked) return { name: `origin/${name}`, head: tracked };
  }
  const fallback = worktrees[0]!;
  return { name: fallback.branch, head: fallback.branch ? fallback.head : "" };
}

const separator = "\x1f";

async function read(root: string): Promise<Git | null> {
  const listing = await attempt(root, ["worktree", "list", "--porcelain"]);
  const worktrees = parseWorktrees(listing.trim());
  if (!worktrees.length) return null;
  const { name: base, head: baseHead } = await baseBranch(root, worktrees);

  const sorted = [
    ...worktrees.filter((worktree) => worktree.branch === base),
    ...worktrees.filter((worktree) => worktree.branch !== base),
  ];
  const sources: (Worktree | { path: null; head: string; branch: string })[] =
    base && baseHead && !sorted.some((worktree) => worktree.branch === base)
      ? [{ path: null, head: baseHead, branch: base }, ...sorted]
      : sorted;

  const lanes: GitLane[] = await Promise.all(
    sources.map(async ({ path, head, branch }) => {
      const changed = path ? parseStatus(await attempt(path, ["status", "--porcelain", "-z"])) : [];
      const isBase = branch !== null && branch === base;
      let ahead = 0;
      let behind = 0;
      let committed: string[] = [];
      if (baseHead && !isBase) {
        const counts = (await attempt(root, ["rev-list", "--left-right", "--count", `${baseHead}...${head}`])).trim();
        [behind, ahead] = counts.split(/\s+/).map(Number) as [number, number];
        const diff = await attempt(root, ["diff", "--name-only", `${baseHead}...${head}`]);
        committed = diff.split("\n").filter(Boolean);
      }
      return {
        path,
        branch,
        head,
        base: isBase,
        fork: null,
        changed: changed.slice(0, fileLimit),
        touched: [...new Set([...committed, ...changed])].slice(0, fileLimit),
        ahead: ahead || 0,
        behind: behind || 0,
      };
    }),
  );

  const heads = [...new Set(lanes.map((lane) => lane.head))].filter((head) => !/^0+$/.test(head));
  const format = ["%H", "%P", "%s", "%an", "%cI"].join(separator);
  const log = await attempt(root, ["log", "--topo-order", `-n${commitLimit}`, `--format=${format}`, ...heads, "--"]);
  const commits: GitCommit[] = log
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [sha, parents, subject, author, date] = line.split(separator) as [string, string, string, string, string];
      return { sha, parents: parents ? parents.split(" ") : [], subject, author, date, lane: -1 };
    });
  const bySha = new Map(commits.map((commit) => [commit.sha, commit]));

  // Each lane claims its first-parent chain until it reaches a commit another lane already claimed,
  // which is where it forked. The base lane goes first, so shared history belongs to it.
  lanes.forEach((lane, index) => {
    for (let sha: string | undefined = lane.head; sha; sha = bySha.get(sha)?.parents[0]) {
      const commit = bySha.get(sha);
      if (!commit) break;
      if (commit.lane !== -1) {
        if (sha !== lane.head) lane.fork = sha;
        break;
      }
      commit.lane = index;
    }
  });
  // Merged side branches belong to the lane of the commit that brought them in.
  for (const commit of commits) {
    if (commit.lane === -1) continue;
    for (const parent of commit.parents) {
      const found = bySha.get(parent);
      if (found && found.lane === -1) found.lane = commit.lane;
    }
  }

  const owners = new Map<string, number[]>();
  lanes.forEach((lane, index) => {
    for (const file of lane.touched) owners.set(file, [...(owners.get(file) ?? []), index]);
  });
  const overlaps = [...owners]
    .filter(([, owned]) => owned.length > 1)
    .map(([file, owned]) => ({ file, lanes: owned }))
    .slice(0, fileLimit);

  return { base, lanes, commits: commits.filter((commit) => commit.lane !== -1), overlaps };
}

const cache = new Map<string, { read: Promise<Git | null>; at: number }>();

export function readGit(root: string) {
  const known = cache.get(root);
  if (known && Date.now() - known.at < cacheLifetime) return known.read;
  const fresh = read(root).catch(() => null);
  cache.set(root, { read: fresh, at: Date.now() });
  return fresh;
}
