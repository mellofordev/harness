import type { AgentStatus, Session } from "@harness/contracts";
import { AgentLogo } from "@/components/agent-logo";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { stateLabels } from "@/lib/format";

const tone: Record<AgentStatus["state"], string> = {
  idle: "bg-muted-foreground/50",
  starting: "bg-(--running) animate-pulse",
  working: "bg-(--running) animate-pulse",
  waiting: "bg-(--highlight)",
  error: "bg-destructive",
};

// Who works in a session, what each one is doing and why one stopped.
export function Agents({ session: { agents } }: { session: Session }) {
  const state = (["error", "working", "starting", "waiting"] as const).find((state) => agents.some((agent) => agent.state === state)) ?? "idle";
  return (
    <Popover>
      <PopoverTrigger
        aria-label={`Agents: ${stateLabels[state]}`}
        className="press flex items-center gap-1.5 rounded-full px-2 py-1.5 outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
      >
        {agents.map(({ name }) => (
          <AgentLogo key={name} name={name} />
        ))}
        <i className={`size-1.5 rounded-full ${tone[state]}`} />
      </PopoverTrigger>
      <PopoverContent align="end" className="w-72 p-1.5">
        <ul>
          {agents.map(({ name, state, error, context }) => (
            <li key={name} className="grid gap-0.5 rounded-lg px-2.5 py-2">
              <span className="flex items-center gap-2.5 text-[13px]">
                <AgentLogo name={name} className="size-3.5" />
                <span className="truncate">{name}</span>
                <span className={`ml-auto flex shrink-0 items-center gap-1.5 text-xs ${state === "error" ? "text-destructive" : "text-muted-foreground"}`}>
                  <i className={`size-1.5 rounded-full ${tone[state]}`} />
                  {stateLabels[state]}
                </span>
              </span>
              {error && <span className="pl-6 text-xs text-muted-foreground">{error}</span>}
              {context !== undefined && (
                <span
                  className="pl-6 text-xs text-muted-foreground tabular-nums"
                  title="It’s compacted into notes before it fills up."
                >
                  Context {Math.round(context * 100)}% full
                </span>
              )}
            </li>
          ))}
        </ul>
      </PopoverContent>
    </Popover>
  );
}
