import type { EngineClient } from "../../engine";

const listenersByClient = new WeakMap<EngineClient, Set<() => void>>();

/** Hears of removals that could not rotate the personal organization. */
export function subscribeToUnfinishedRemovals(
  client: EngineClient,
  listener: () => void,
): () => void {
  const listeners = listenersByClient.get(client) ?? new Set();
  listenersByClient.set(client, listeners.add(listener));
  return () => {
    listeners.delete(listener);
  };
}

/** Asks whoever follows `client` to finish the removal's rotation later. */
export function reportUnfinishedRemoval(client: EngineClient): void {
  for (const listener of listenersByClient.get(client) ?? []) listener();
}
