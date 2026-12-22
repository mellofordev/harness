import { execFile } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

// The message is safe to show to the user.
export class SetupError extends Error {}

const execFileAsync = promisify(execFile);

// Keep OS keychain access, but don't pass API credentials or parent session IDs.
export function loginEnvironment() {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        !/^(ANTHROPIC_|CLAUDE|OPENAI_|CODEX_|HARNESS_)/i.test(key) ||
        key === "CLAUDE_CONFIG_DIR" ||
        key === "CODEX_HOME",
    ),
  );
}

export function locate(name: string) {
  for (const directory of (process.env.PATH ?? "").split(delimiter)) {
    if (!directory) continue;
    const file = join(directory, name);
    try {
      accessSync(file, constants.X_OK);
      return file;
    } catch {
      continue;
    }
  }
  return null;
}

export function executable(name: string) {
  const file = locate(name);
  if (!file) throw new SetupError(`Install ${name} and make it available on PATH.`);
  return file;
}

export async function output(file: string, args: string[], options: { cwd: string; signal: AbortSignal }) {
  const { stdout, stderr } = await execFileAsync(file, args, { ...options, env: loginEnvironment() });
  return stdout || stderr;
}

export const adapterScript = (name: "claude-agent-acp" | "codex-acp") =>
  fileURLToPath(new URL("dist/index.js", import.meta.resolve(`@agentclientprotocol/${name}/package.json`)));
