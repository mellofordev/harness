import { ArrowUp, Square } from "lucide-react";
import { useState } from "react";
import { useSend, useStop, type Target } from "@/lib/api";
import { Button } from "@/components/ui/button";

function StopButton({ sessionId }: { sessionId: number }) {
  const stop = useStop(sessionId);
  return (
    <Button
      type="button"
      size="icon"
      variant="secondary"
      className="rounded-full"
      aria-label="Stop agents"
      disabled={stop.isPending}
      onClick={() => stop.mutate()}
    >
      <Square className="size-3 fill-current" />
    </Button>
  );
}

// Starts a session in a folder, or writes to one.
export function Composer({ target, placeholder, running = false }: { target: Target; placeholder: string; running?: boolean }) {
  const [draft, setDraft] = useState("");
  const send = useSend(target);
  const isNew = "folder" in target;
  const empty = !draft.trim();

  return (
    <form
      className="w-full"
      onSubmit={(event) => {
        event.preventDefault();
        if (!empty && !send.isPending) send.mutate(draft, { onSuccess: () => setDraft("") });
      }}
    >
      <div className="rounded-2xl border bg-(--panel) transition-colors focus-within:border-input">
        <textarea
          autoFocus
          aria-label="Message"
          placeholder={placeholder}
          className={`field-sizing-content block max-h-[40dvh] ${isNew ? "min-h-20" : "min-h-11"} w-full resize-none bg-transparent px-4 pt-3.5 text-[15px] leading-relaxed outline-none placeholder:text-muted-foreground`}
          maxLength={20_000}
          value={draft}
          readOnly={send.isPending}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
            event.preventDefault();
            event.currentTarget.form?.requestSubmit();
          }}
        />
        <div className="flex items-center justify-end gap-2 px-2.5 pb-2.5">
          {running && !isNew && <StopButton sessionId={target.sessionId} />}
          {(!running || !empty) && (
            <Button
              type="submit"
              size="icon"
              className="rounded-full bg-(--send) text-white hover:bg-(--send) hover:brightness-110 disabled:bg-muted disabled:text-muted-foreground disabled:opacity-100"
              aria-label="Send"
              disabled={empty || send.isPending}
            >
              <ArrowUp strokeWidth={2.25} />
            </Button>
          )}
        </div>
      </div>
    </form>
  );
}
