import { createServer } from "node:http";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { RPCHandler } from "@orpc/server/node";
import { claude, codex } from "@harness/providers";
import { createHarness } from "./harness.ts";
import { openStore } from "./store.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const store = openStore(resolve(root, process.env.HARNESS_DB ?? ".harness/board.sqlite"));
const harness = createHarness(
  store,
  { "Claude Code": claude, Codex: codex },
  resolve(root, "projects"),
);
const handler = new RPCHandler(harness.router);

const server = createServer(async (request, response) => {
  const origin = request.headers.origin;
  if (
    (origin && origin !== "http://127.0.0.1:5173") ||
    !["127.0.0.1:4317", "127.0.0.1:5173"].includes(request.headers.host ?? "")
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
