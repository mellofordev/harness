import type { AgentName, Choices, Client, Entry, ProjectView, Settings, Thread } from "@harness/contracts";
import { createORPCClient, ORPCError } from "@orpc/client";
import { RPCLink } from "@orpc/client/fetch";
import { skipToken, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { toast } from "sonner";

const client: Client = createORPCClient(new RPCLink({ url: location.origin + "/rpc" }));

const retryDelay = 1000;
// The server sends something at least every 10 seconds.
const silenceLimit = 25_000;

// Keeps the thread list and the open thread current from one server stream.
export function useLiveUpdates(threadId: number | null) {
  const queries = useQueryClient();
  const [offline, setOffline] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const entriesKey = ["entries", threadId];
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
      const after = queries.getQueryData<Entry[]>(entriesKey)?.at(-1)?.id ?? 0;
      for await (const { threads, entries } of await client.watch({ threadId, after }, { signal: attempt })) {
        if (signal.aborted) return;
        onEvent();
        setOffline(false);
        if (threads) queries.setQueryData<Thread[]>(["threads"], threads);
        queries.setQueryData<Entry[]>(entriesKey, (known = []) =>
          entries.length ? [...known, ...entries] : known,
        );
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
  }, [queries, threadId]);
  return { offline };
}

// Keeps a project's git state, sessions and messages current while it is shown.
export function useProjectView(projectId: number) {
  const [view, setView] = useState<ProjectView | null>(null);
  const [offline, setOffline] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function follow() {
      const attempt = new AbortController();
      const giveUp = () => attempt.abort();
      signal.addEventListener("abort", giveUp, { once: true });
      let silence = setTimeout(giveUp, silenceLimit);
      try {
        for await (const next of await client.watchProject({ projectId }, { signal: attempt.signal })) {
          if (signal.aborted) return;
          clearTimeout(silence);
          silence = setTimeout(giveUp, silenceLimit);
          setOffline(false);
          if (next) setView(next);
        }
      } finally {
        clearTimeout(silence);
        signal.removeEventListener("abort", giveUp);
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
  }, [projectId]);
  return { view, offline };
}

export const useThreads = () => useQuery<Thread[]>({ queryKey: ["threads"], queryFn: skipToken });

export const useEntries = (threadId: number) =>
  useQuery<Entry[]>({ queryKey: ["entries", threadId], queryFn: skipToken });

export function useHarnesses() {
  return useQuery({ queryKey: ["harnesses"], queryFn: () => client.harnesses(), staleTime: 60_000 });
}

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

export const useAgentOptions = (agent: AgentName) =>
  useQuery({
    queryKey: ["options", agent],
    queryFn: () => client.options({ agent }),
    staleTime: 10 * 60_000,
    retry: false,
  });

export type Setup = { lead: AgentName | null; choices: Choices };

export function useConfigure(threadId: number) {
  return useMutation({
    mutationFn: (changes: { lead?: AgentName; choices?: Choices; settings?: Partial<Settings> }) =>
      client.configure({ threadId, ...changes }),
    onError: (error) => toast.error(errorMessage(error, "Couldn’t save that.")),
  });
}

export function errorMessage(error: Error, fallback: string) {
  if (!(error instanceof ORPCError) || error.status >= 500) return fallback;
  const issue = (error.data as { issues?: { message: string }[] } | undefined)?.issues?.[0];
  return issue?.message ?? error.message;
}

export function useSend(threadId: number | null, folder: string | null, setup: Setup) {
  const queries = useQueryClient();
  return useMutation({
    mutationFn: async (text: string) => {
      if (threadId !== null) {
        await client.send({ threadId, text });
        return;
      }
      const thread = await client.create({ text, folder, ...setup });
      queries.setQueryData<Thread[]>(["threads"], (threads = []) => [
        thread,
        ...threads.filter(({ id }) => id !== thread.id),
      ]);
      openThread(thread.id);
    },
    onError: (error) =>
      toast.error(errorMessage(error, "Couldn’t send your message"), {
        description: error instanceof ORPCError && error.status < 500 ? undefined : "Check that the server is running and try again.",
      }),
  });
}

export function useProjectUsage(projectId: number, enabled: boolean) {
  return useQuery({
    queryKey: ["projectUsage", projectId],
    queryFn: () => client.projectUsage({ projectId }),
    enabled,
    refetchInterval: enabled ? 15_000 : false,
  });
}

export function useStop(threadId: number) {
  return useMutation({
    mutationFn: () => client.stop({ threadId }),
    onSuccess: () => toast("Stopped the agents"),
    onError: (error) => toast.error(errorMessage(error, "Couldn’t stop the agents.")),
  });
}

export const isRunning = (thread: Thread) =>
  thread.agents.some(({ state }) => state !== "idle" && state !== "error");

export function openThread(id: number | null) {
  location.hash = id === null ? "" : `/${id}`;
}

function subscribe(listener: () => void) {
  window.addEventListener("hashchange", listener);
  return () => window.removeEventListener("hashchange", listener);
}

export function useThreadId() {
  const hash = useSyncExternalStore(subscribe, () => location.hash);
  const id = Number(hash.slice(2));
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}
