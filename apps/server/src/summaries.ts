import type { AgentChoice, AgentProvider, AgentTool, Tokens } from "@harness/providers";

const writeLimit = 10 * 60_000;
export const summaryLimit = 6_000;

const instructions = `You write summaries of a team's message board for the people and agents who join
later. You can read the board through tools but you can't change files, and nobody can answer
questions while you work. Reply with only the summary.`;

// Long summaries are cut at a paragraph or sentence and say so, so a reader knows something is missing.
export function shorten(text: string, limit = summaryLimit) {
  if (text.length <= limit) return text;
  const cut = text.slice(0, limit);
  const end = Math.max(cut.lastIndexOf("\n\n"), cut.lastIndexOf(". ") + 1);
  const kept = end > limit / 2 ? cut.slice(0, end) : cut;
  return `${kept.trimEnd()}\n\n[Shortened from ${text.length} characters.]`;
}

// Writes in a session of its own, so the summary comes from the board rather than one agent's memory
// and doesn't fill that agent's context.
export async function writeSummary(options: {
  provider: AgentProvider;
  cwd: string;
  prompt: string;
  tools: AgentTool[];
  choice?: AgentChoice;
  onUsage?: (models: { model: string | null; tokens: Tokens }[]) => void;
  signal?: AbortSignal;
}): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), writeLimit);
  timer.unref();
  options.signal?.addEventListener("abort", () => controller.abort());
  try {
    const session = await options.provider.open({
      cwd: options.cwd,
      instructions,
      tools: options.tools,
      signal: controller.signal,
    });
    try {
      const reply = (async () => {
        for await (const event of session.events) {
          if (event.type === "usage") options.onUsage?.(event.models);
          if (event.type === "error") return null;
          if (event.type === "turn.ended") return event.outcome === "completed" ? event.text.trim() || null : null;
        }
        return null;
      })();
      const aborted = new Promise<null>((resolve) => controller.signal.addEventListener("abort", () => resolve(null)));
      if (options.choice) await session.choose(options.choice);
      await session.send(options.prompt);
      return await Promise.race([reply, aborted]);
    } finally {
      await session.close().catch(() => {});
    }
  } catch (cause) {
    console.error("Summary:", cause);
    return null;
  } finally {
    clearTimeout(timer);
  }
}
