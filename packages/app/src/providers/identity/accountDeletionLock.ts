import type { Tearleads } from "@tearleads/client-sdk";
import { createMemoryStore, type MemoryStore } from "../../utils/memoryStore";
import { useTearleads } from "../sdk/TearleadsProvider";
import { useTearleadsStoreSnapshot } from "../sdk/useTearleadsSubscription";

const lockStoreByRuntime = new WeakMap<Tearleads, MemoryStore<boolean>>();

function getOrCreateAccountDeletionLockStore(
  sdk: Tearleads,
): MemoryStore<boolean> {
  let store = lockStoreByRuntime.get(sdk);
  if (!store) {
    store = createMemoryStore(false);
    lockStoreByRuntime.set(sdk, store);
  }
  return store;
}

/**
 * Publishes whether an account deletion, outcome verification, or post-delete
 * local cleanup lock is active for this SDK runtime so lower-layer and tray
 * surfaces (such as Pair Device) refuse identity changes until it settles.
 */
export function setAccountDeletionLocked(
  sdk: Tearleads,
  locked: boolean,
): void {
  const store = getOrCreateAccountDeletionLockStore(sdk);
  if (store.snapshot !== locked) {
    store.set(locked);
  }
}

/** True while account deletion or post-delete cleanup locks identity changes. */
export function useAccountDeletionLocked(): boolean {
  return useTearleadsStoreSnapshot(
    getOrCreateAccountDeletionLockStore(useTearleads()),
  );
}
