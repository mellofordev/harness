import { acpProvider } from "./acp.ts";
import { adapterScript, executable, output, SetupError } from "./environment.ts";

const disabled = ["apps", "plugins", "hooks", "multi_agent", "browser_use", "computer_use"];

export const codex = acpProvider(async (options) => {
  const cli = executable("codex");
  const [login, servers] = await Promise.all([
    output(cli, ["login", "status"], options).catch(() => ""),
    output(cli, [...disabled.flatMap((name) => ["--disable", name]), "mcp", "list", "--json"], options),
  ]);
  if (!login.includes("ChatGPT")) throw new SetupError("Sign in with ChatGPT using codex login.");
  // The user's MCP servers run outside the sandbox. An empty mcp_servers override is merged with
  // their config rather than replacing it, so each server has to be turned off by name.
  const names = (JSON.parse(servers) as { name: string }[]).map(({ name }) => name);
  const config = {
    model_provider: "openai",
    web_search: "disabled",
    agents: { enabled: false },
    features: Object.fromEntries(disabled.map((feature) => [feature, false])),
    mcp_servers: Object.fromEntries(names.map((name) => [name, { enabled: false }])),
  };
  return {
    name: "Codex",
    script: adapterScript("codex-acp"),
    env: { CODEX_PATH: cli, CODEX_CONFIG: JSON.stringify(config), NO_BROWSER: "1" },
    // Approval requests come to the harness, which rejects them.
    mode: "workspace-write",
    // These make Codex delegate or keep going on its own, which the harness decides instead.
    hiddenEfforts: ["ultra", "persistent"],
  };
});
