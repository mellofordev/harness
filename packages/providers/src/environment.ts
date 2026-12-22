import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";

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

export function executable(name: string) {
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
  throw new Error(`Install ${name} and make it available on PATH.`);
}
