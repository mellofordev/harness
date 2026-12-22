import type { Client } from "@harness/contracts";
import { createORPCClient } from "@orpc/client";
import { RPCLink } from "@orpc/client/fetch";

const client: Client = createORPCClient(new RPCLink({ url: "http://127.0.0.1:4317/rpc" }));
const [command, ...args] = process.argv.slice(2);

async function run() {
  const threadId = Number(args[0]);
  switch (command) {
    case "new":
      return client.create({ text: args.join(" "), folder: process.env.HARNESS_FOLDER ?? null });
    case "threads":
      return client.threads();
    case "send":
      return client.send({ threadId, text: args.slice(1).join(" ") });
    case "show":
      return client.entries({ threadId, after: Number(args[1] ?? 0) });
    case "stop":
      return client.stop({ threadId });
    case "handoff":
      return client.handoff({ threadId });
    case "usage":
      return client.usage({ threadId });
    default:
      throw new Error(
        "Use new <task>, threads, show <id> [after], send <id> <message>, stop <id>, handoff <id> or usage <id>.",
      );
  }
}

try {
  const result = await run();
  console.log(typeof result === "string" ? result : JSON.stringify(result ?? null, null, 2));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
