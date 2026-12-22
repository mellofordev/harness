import type { Thread } from "@harness/contracts";
import { ArrowUp, Square } from "lucide-react";
import { useState } from "react";
import { errorMessage, isRunning, useConfigure, useSend, useStop } from "@/lib/api";
import { AgentSetup, useSavedSetup } from "@/components/agent-setup";
import { Button } from "@/components/ui/button";

function StopButton({ threadId }: { threadId: number }) {
  const stop = useStop(threadId);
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

function ThreadSetup({ thread }: { thread: Thread }) {
  const configure = useConfigure(thread.id);
  return (
    <>
      {configure.isError && (
        <p role="alert" className="mr-auto pl-1.5 text-xs text-destructive">
          {errorMessage(configure.error, "Couldn’t save that.")}
        </p>
      )}
      <AgentSetup
        setup={thread}
        isNew={false}
        running={isRunning(thread)}
        onLead={(lead) => lead && configure.mutate({ lead })}
        onChoices={(choices) => configure.mutate({ choices })}
      />
    </>
  );
}

export function Composer({
  thread,
  folder = null,
  placeholder,
}: {
  thread?: Thread;
  folder?: string | null;
  placeholder: string;
}) {
  const threadId = thread?.id ?? null;
  const running = thread !== undefined && isRunning(thread);
  const [setup, saveSetup] = useSavedSetup();
  const [draft, setDraft] = useState("");
  const send = useSend(threadId, folder, setup);
  const empty = !draft.trim();

  return (
    <form
      className="w-full"
      onSubmit={(event) => {
        event.preventDefault();
        if (!empty && !send.isPending) send.mutate(draft, { onSuccess: () => setDraft("") });
      }}
    >
      {send.isError && (
        <p role="alert" className="mb-2 text-sm text-destructive">
          {errorMessage(
            send.error,
            "Couldn’t send your message. Check that the server is running and try again.",
          )}
        </p>
      )}
      <div className="rounded-2xl border bg-(--panel) transition-colors focus-within:border-input">
        <textarea
          autoFocus
          aria-label="Message"
          placeholder={placeholder}
          className={`field-sizing-content block max-h-[40dvh] ${threadId === null ? "min-h-20" : "min-h-11"} w-full resize-none bg-transparent px-4 pt-3.5 text-[15px] leading-relaxed outline-none placeholder:text-muted-foreground`}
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
          {thread ? (
            <ThreadSetup thread={thread} />
          ) : (
            <AgentSetup
              setup={setup}
              isNew
              running={false}
              onLead={(lead) => saveSetup({ ...setup, lead })}
              onChoices={(choices) => saveSetup({ ...setup, choices })}
            />
          )}
          {running && threadId !== null && <StopButton threadId={threadId} />}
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
