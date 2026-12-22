import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import type { FolderListing } from "@harness/contracts";
import { ORPCError } from "@orpc/server";

const problem = (message: string) => new ORPCError("BAD_REQUEST", { message });

function resolveFolder(path: string) {
  const full = path === "~" || path.startsWith("~/") ? join(homedir(), path.slice(1)) : path;
  if (!isAbsolute(full)) throw problem("Enter a full path, such as ~/Documents.");
  try {
    const real = realpathSync.native(full);
    if (statSync(real).isDirectory()) return real;
  } catch {}
  throw problem("That folder doesn’t exist.");
}

// Write access to these would let an agent change shell startup files, keys or app settings.
function refusal(folder: string) {
  const home = realpathSync.native(homedir());
  if (!relative(folder, home).startsWith("..")) return "Choose a folder inside your home folder.";
  const top = relative(home, folder).split(sep)[0]!;
  if (top !== ".." && (top.startsWith(".") || top === "Library")) {
    return "This folder holds settings or credentials, so agents can’t work here.";
  }
  return null;
}

export function usableFolder(path: string) {
  const folder = resolveFolder(path);
  const reason = refusal(folder);
  if (reason) throw problem(reason);
  return folder;
}

export function createProject(projects: string, title: string) {
  mkdirSync(projects, { recursive: true });
  const words = title.normalize("NFKD").toLowerCase().match(/[a-z0-9]+/g) ?? ["project"];
  let base = words[0]!.slice(0, 40);
  for (const word of words.slice(1)) {
    if (base.length + word.length >= 40) break;
    base += `-${word}`;
  }
  for (let copy = 1; ; copy++) {
    const folder = join(projects, copy === 1 ? base : `${base}-${copy}`);
    try {
      mkdirSync(folder);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw error;
    }
    // The default location is inside this repository. Without its own, git would act on the harness.
    spawnSync("git", ["init", "--quiet"], { cwd: folder, stdio: "ignore" });
    return realpathSync.native(folder);
  }
}

export function listFolder(path: string): FolderListing {
  const folder = resolveFolder(path);
  let folders: string[];
  try {
    folders = readdirSync(folder, { withFileTypes: true })
      .filter((item) => item.isDirectory() && !item.name.startsWith("."))
      .map((item) => item.name)
      .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base", numeric: true }));
  } catch {
    throw problem("That folder can’t be opened.");
  }
  const parent = dirname(folder);
  return { path: folder, parent: parent === folder ? null : parent, folders, refusal: refusal(folder) };
}

export function createFolder(parent: string, name: string) {
  const folder = join(resolveFolder(parent), name);
  const reason = refusal(folder);
  if (reason) throw problem(reason);
  try {
    mkdirSync(folder);
  } catch (error) {
    const exists = (error as NodeJS.ErrnoException).code === "EEXIST";
    throw problem(exists ? "Something with that name already exists." : "Couldn’t create the folder here.");
  }
  return listFolder(folder);
}
