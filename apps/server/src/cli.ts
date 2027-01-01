import type { Client } from "@harness/contracts";
import { createORPCClient } from "@orpc/client";
import { RPCLink } from "@orpc/client/fetch";

const client: Client = createORPCClient(new RPCLink({ url: "http://127.0.0.1:4317/rpc" }));
const [command, ...args] = process.argv.slice(2);

async function run() {
  const id = Number(args[0]);
  const text = args.slice(1).join(" ");
  switch (command) {
    case "list":
      return client.overview();
    case "new":
      return client.start({ text: args.join(" "), folder: process.env.HARNESS_FOLDER ?? null });
    case "reply":
      return client.reply({ sessionId: id, text });
    case "show":
      return client.messages({ sessionId: id, after: Number(args[1] ?? 0) });
    case "stop":
      return client.stop({ sessionId: id });
    case "usage":
      return client.usage({ projectId: id });
    default:
      throw new Error(
        "Use new <request>, list, reply <session id> <message>, show <session id> [after], stop <session id> or usage <project id>.",
      );
  }
}

try {
  console.log(JSON.stringify((await run()) ?? null, null, 2));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
