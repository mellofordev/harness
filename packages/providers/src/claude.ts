import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { acpProvider, toolServer } from "./acp.ts";
import { adapterScript, executable, output, SetupError } from "./environment.ts";

const webTools = ["WebSearch", "WebFetch"];

// The user's settings file isn't loaded, because it can add hooks and plugins that run outside the
// sandbox. Their model and effort still apply.
function preferences() {
  try {
    const folder = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
    const { model, effortLevel } = JSON.parse(readFileSync(join(folder, "settings.json"), "utf8"));
    return { model, effortLevel };
  } catch {
    return {};
  }
}

export const claude = acpProvider(async (options) => {
  const cli = executable("claude");
  const account = JSON.parse(await output(cli, ["auth", "status"], options).catch(() => "{}"));
  if (account.apiProvider !== "firstParty" || !account.subscriptionType || account.apiKeySource) {
    throw new SetupError("Sign in with a Claude subscription using claude auth login.");
  }
  const web = options.web ? webTools : [];
  return {
    name: "Claude Code",
    script: adapterScript("claude-agent-acp"),
    env: { CLAUDE_CODE_EXECUTABLE: cli, CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1" },
    // Edits stay in cwd and shell commands stay in the sandbox. Anything else is denied.
    mode: "acceptEdits",
    readsSteers: true,
    meta: {
      claudeCode: {
        options: {
          persistSession: false,
          tools: ["Bash", "Read", "Write", "Edit", "Glob", "Grep", "NotebookEdit", ...web],
          allowedTools: [`mcp__${toolServer}`, ...web],
          allowDangerouslySkipPermissions: false,
          strictMcpConfig: true,
          settingSources: [],
          settings: { ...preferences(), disableAllHooks: true },
          sandbox: {
            enabled: true,
            failIfUnavailable: true,
            autoAllowBashIfSandboxed: true,
            allowUnsandboxedCommands: false,
          },
        },
      },
    },
  };
});
