export function createChanges() {
  const listeners = new Set<() => void>();
  return {
    notify() {
      for (const listener of listeners) listener();
      listeners.clear();
    },
    // Resolves on the next change, or after the time limit if there is none.
    next(limit: number, signal?: AbortSignal) {
      return new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          listeners.delete(done);
          signal?.removeEventListener("abort", done);
          resolve();
        };
        const timer = setTimeout(done, limit);
        timer.unref();
        listeners.add(done);
        signal?.addEventListener("abort", done, { once: true });
      });
    },
  };
}
