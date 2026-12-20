import type { EngineClient } from "../../engine";

/** A device was removed here, which gave its user a new key. */
interface DeviceRemoval {
  /** Whether the groups of the personal organization have a new key already. */
  readonly personalOrgRotated: boolean;
}

type RemovalListener = (removal: DeviceRemoval) => void;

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

/** Asks whoever follows `client` to rotate what the removed device can open. */
export function reportDeviceRemoval(
  client: EngineClient,
  removal: DeviceRemoval,
): void {
  for (const listener of listenersByClient.get(client) ?? []) listener(removal);
}
