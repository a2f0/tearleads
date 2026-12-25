import type { EngineClient } from "../../engine";

type RemovalListener = () => void;

const listenersByClient = new WeakMap<EngineClient, Set<RemovalListener>>();

/** Hears of the devices that are removed through `client`. */
export function subscribeToDeviceRemovals(
  client: EngineClient,
  listener: RemovalListener,
): () => void {
  const listeners = listenersByClient.get(client) ?? new Set();
  listenersByClient.set(client, listeners.add(listener));
  return () => {
    listeners.delete(listener);
  };
}

/** Asks shared-organization followers on `client` to check what the removed device can open. */
export function reportDeviceRemoval(client: EngineClient): void {
  for (const listener of listenersByClient.get(client) ?? []) listener();
}
