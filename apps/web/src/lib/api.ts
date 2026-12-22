import type { Client, Entry, Thread } from "@harness/contracts";
import { createORPCClient, ORPCError } from "@orpc/client";
import { RPCLink } from "@orpc/client/fetch";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";

const client: Client = createORPCClient(new RPCLink({ url: location.origin + "/rpc" }));

export function useThreads() {
  return useQuery({
    queryKey: ["threads"],
    queryFn: () => client.threads(),
    refetchInterval: 1000,
    retry: false,
  });
}

export function useEntries(threadId: number) {
  const queries = useQueryClient();
  const queryKey = ["entries", threadId];
  return useQuery({
    queryKey,
    queryFn: async () => {
      const known = queries.getQueryData<Entry[]>(queryKey) ?? [];
      const added = await client.entries({ threadId, after: known.at(-1)?.id ?? 0 });
      return added.length ? [...known, ...added] : known;
    },
    refetchInterval: 1000,
    retry: false,
  });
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
    onSuccess: ({ path }) => {
      void queries.invalidateQueries({ queryKey: ["folder"] });
      onSuccess(path);
    },
  });
}

export function errorMessage(error: Error, fallback: string) {
  if (!(error instanceof ORPCError) || error.status >= 500) return fallback;
  const issue = (error.data as { issues?: { message: string }[] } | undefined)?.issues?.[0];
  return issue?.message ?? error.message;
}

export function useSend(threadId: number | null, folder: string | null = null) {
  const queries = useQueryClient();
  return useMutation({
    mutationFn: async (text: string) => {
      if (threadId !== null) {
        await client.send({ threadId, text });
        return;
      }
      const thread = await client.create({ text, folder });
      queries.setQueryData<Thread[]>(["threads"], (threads = []) => [thread, ...threads]);
      openThread(thread.id);
    },
    onSuccess: () => queries.invalidateQueries(),
  });
}

export function useStop(threadId: number) {
  const queries = useQueryClient();
  return useMutation({
    mutationFn: () => client.stop({ threadId }),
    onSuccess: () => queries.invalidateQueries(),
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
