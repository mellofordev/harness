import { createServer } from "node:http";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { RPCHandler } from "@orpc/server/node";
import { agentNames } from "@harness/contracts";
import { claude, codex, installed } from "@harness/providers";
import { createHarness } from "./harness.ts";
import { openStore } from "./store.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const store = openStore(resolve(root, process.env.HARNESS_DB ?? ".harness/board.sqlite"));
const harness = createHarness(
  store,
  { "Claude Code": claude, Codex: codex },
  resolve(root, "projects"),
  () => agentNames.filter(installed),
);
const handler = new RPCHandler(harness.router);

const hosts = ["127.0.0.1", "localhost"];
const origins = hosts.map((host) => `http://${host}:5173`);
const addresses = hosts.flatMap((host) => [`${host}:4317`, `${host}:5173`]);

const server = createServer(async (request, response) => {
  const origin = request.headers.origin;
  if (
    (origin && !origins.includes(origin)) ||
    !addresses.includes(request.headers.host ?? "")
  ) {
    response.writeHead(403).end();
    return;
  }
  const { matched } = await handler.handle(request, response, { prefix: "/rpc" });
  if (!matched) response.writeHead(404).end();
});

server.listen(4317, "127.0.0.1");

function shutdown() {
  harness.close();
  server.close(() => store.close());
  server.closeAllConnections();
}
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
