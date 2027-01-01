import type { Client, Message, Overview, Session } from "@harness/contracts";
import { createORPCClient, ORPCError } from "@orpc/client";
import { RPCLink } from "@orpc/client/fetch";
import { skipToken, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { toast } from "sonner";

const client: Client = createORPCClient(new RPCLink({ url: location.origin + "/rpc" }));

const retryDelay = 1000;
// The server sends something at least every 10 seconds.
const silenceLimit = 25_000;

// Keeps the session list and the open session current from one server stream.
export function useLiveUpdates(sessionId: number | null) {
  const queries = useQueryClient();
  const [offline, setOffline] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const messagesKey = ["messages", sessionId];
    async function follow() {
      const attempt = new AbortController();
      const giveUp = () => attempt.abort();
      signal.addEventListener("abort", giveUp, { once: true });
      let silence = setTimeout(giveUp, silenceLimit);
      try {
        await receive(attempt.signal, () => {
          clearTimeout(silence);
          silence = setTimeout(giveUp, silenceLimit);
        });
      } finally {
        clearTimeout(silence);
        signal.removeEventListener("abort", giveUp);
      }
    }
    async function receive(attempt: AbortSignal, onEvent: () => void) {
      const after = queries.getQueryData<Message[]>(messagesKey)?.at(-1)?.id ?? 0;
      for await (const { overview, messages } of await client.watch({ sessionId, after }, { signal: attempt })) {
        if (signal.aborted) return;
        onEvent();
        setOffline(false);
        if (overview) queries.setQueryData<Overview>(["overview"], overview);
        queries.setQueryData<Message[]>(messagesKey, (known = []) => (messages.length ? [...known, ...messages] : known));
      }
    }
    async function run() {
      while (!signal.aborted) {
        await follow().catch(() => {});
        if (signal.aborted) return;
        setOffline(true);
        await new Promise((resolve) => setTimeout(resolve, retryDelay));
      }
    }
    void run();
    return () => controller.abort();
  }, [queries, sessionId]);
  return { offline };
}

export const useOverview = () => useQuery<Overview>({ queryKey: ["overview"], queryFn: skipToken });

export const useMessages = (sessionId: number) =>
  useQuery<Message[]>({ queryKey: ["messages", sessionId], queryFn: skipToken });

export function useFolder(path: string) {
  return useQuery({
    queryKey: ["folder", path],
    queryFn: () => client.listFolder({ path }),
    placeholderData: (previous) => previous,
    retry: false,
  });
}

export function useCreateFolder(onSuccess: (path: string) => void) {
  const queries = useQueryClient();
  return useMutation({
    mutationFn: (input: { parent: string; name: string }) => client.createFolder(input),
    onSuccess: ({ path }, { name }) => {
      void queries.invalidateQueries({ queryKey: ["folder"] });
      toast.success(`Created ${name}`);
      onSuccess(path);
    },
    onError: (error) => toast.error(errorMessage(error, "Couldn’t create the folder. Check that the server is running.")),
  });
}

export function useConnectionToast(offline: boolean) {
  const wasOffline = useRef(false);
  useEffect(() => {
    if (offline) {
      const timer = setTimeout(() => {
        wasOffline.current = true;
        toast.loading("Can’t reach the server", { id: "connection", description: "Retrying…", duration: Infinity });
      }, 1200);
      return () => clearTimeout(timer);
    }
    if (wasOffline.current) {
      wasOffline.current = false;
      toast.success("Reconnected", { id: "connection", description: undefined, duration: 2500 });
    }
  }, [offline]);
}

export function errorMessage(error: Error, fallback: string) {
  if (!(error instanceof ORPCError) || error.status >= 500) return fallback;
  const issue = (error.data as { issues?: { message: string }[] } | undefined)?.issues?.[0];
  return issue?.message ?? error.message;
}

function reportFailure(error: Error, fallback: string) {
  const unclear = !(error instanceof ORPCError) || error.status >= 500;
  toast.error(errorMessage(error, fallback), {
    description: unclear ? "Check that the server is running and try again." : undefined,
  });
}

// A session to write to, or the folder to start one in. Without a folder, it gets a new one.
export type Target = { sessionId: number } | { folder: string | null };

export function useSend(target: Target) {
  const queries = useQueryClient();
  return useMutation({
    mutationFn: async (text: string) => {
      if ("sessionId" in target) return void (await client.reply({ ...target, text }));
      const { id } = await client.start({ ...target, text });
      queries.setQueryData<Overview>(["overview"], await client.overview());
      location.hash = pathTo(id);
    },
    onError: (error) => reportFailure(error, "Couldn’t send your message"),
  });
}

export function useStop(sessionId: number) {
  return useMutation({
    mutationFn: () => client.stop({ sessionId }),
    onSuccess: () => toast("Stopped the agents"),
    onError: (error) => reportFailure(error, "Couldn’t stop the agents"),
  });
}

export function useUsage(projectId: number) {
  return useQuery({
    queryKey: ["usage", projectId],
    queryFn: () => client.usage({ projectId }),
    refetchInterval: 15_000,
  });
}

export const isActive = ({ status }: Session) => status === "working" || status === "waiting";

// Sessions that agents opened from this one, and from those in turn.
export function openedFrom(id: number, sessions: Session[]): Session[] {
  return sessions
    .filter((session) => session.openedFrom === id)
    .flatMap((session) => [session, ...openedFrom(session.id, sessions)]);
}

export const pathTo = (sessionId: number) => `#/${sessionId}`;

function subscribe(listener: () => void) {
  window.addEventListener("hashchange", listener);
  return () => window.removeEventListener("hashchange", listener);
}

export function useSelectedSession() {
  const hash = useSyncExternalStore(subscribe, () => location.hash);
  return Number(hash.match(/^#\/(\d{1,15})$/)?.[1]) || null;
}
