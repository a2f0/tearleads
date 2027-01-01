import type { EngineClient } from "../../engine";

/**
 * The listeners of each engine client. A listener that is added while the others are told
 * hears of the next change, and one that throws does not keep the rest from hearing.
 */
export function createClientListeners<
  Args extends ReadonlyArray<unknown> = [],
>() {
  const byClient = new WeakMap<EngineClient, Set<(...args: Args) => void>>();
  return {
    notify(client: EngineClient, ...args: Args): void {
      for (const listener of Array.from(byClient.get(client) ?? [])) {
        try {
          listener(...args);
        } catch {
          // Listener errors must not break sibling subscribers.
        }
      }
    },
    subscribe(
      client: EngineClient,
      listener: (...args: Args) => void,
    ): () => void {
      const listeners = byClient.get(client) ?? new Set();
      byClient.set(client, listeners);
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
