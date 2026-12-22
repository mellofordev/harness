import { acpProvider, toolServer } from "./acp.ts";
import { adapterScript, executable, output, SetupError } from "./environment.ts";

export const claude = acpProvider(async (options) => {
  const cli = executable("claude");
  const account = JSON.parse(await output(cli, ["auth", "status"], options).catch(() => "{}"));
  if (account.apiProvider !== "firstParty" || !account.subscriptionType || account.apiKeySource) {
    throw new SetupError("Sign in with a Claude subscription using claude auth login.");
  }
  return {
    name: "Claude Code",
    script: adapterScript("claude-agent-acp"),
    env: { CLAUDE_CODE_EXECUTABLE: cli, CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1" },
    // Edits stay in cwd and shell commands stay in the sandbox. Anything else is denied.
    mode: "acceptEdits",
    meta: {
      claudeCode: {
        options: {
          persistSession: false,
          tools: ["Bash", "Read", "Write", "Edit", "Glob", "Grep"],
          allowedTools: [`mcp__${toolServer}`],
          allowDangerouslySkipPermissions: false,
          strictMcpConfig: true,
          settingSources: [],
          settings: { disableAllHooks: true },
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
