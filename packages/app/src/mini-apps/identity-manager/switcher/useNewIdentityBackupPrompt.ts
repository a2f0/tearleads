import type { Tearleads } from "@tearleads/client-sdk";
import { useCallback } from "react";
import { useTearleads } from "../../../providers/sdk/TearleadsProvider";
import { useTearleadsStoreSnapshot } from "../../../providers/sdk/useTearleadsSubscription";
import {
  createMemoryStore,
  type MemoryStore,
} from "../../../utils/memoryStore";

type PendingBackupStore = MemoryStore<ReadonlySet<string>>;

/**
 * Identities Identity Manager created whose recovery key the user has not yet
 * agreed is backed up, per SDK instance. Identity Manager remounts as the
 * active identity changes and may be closed, so the window cannot hold this
 * itself. Memory only: a reload forgets it, as onboarding forgets its prompt.
 */
const pendingByRuntime = new WeakMap<Tearleads, PendingBackupStore>();

function getOrCreatePendingBackupStore(sdk: Tearleads): PendingBackupStore {
  let store = pendingByRuntime.get(sdk);
  if (!store) {
    store = createMemoryStore<ReadonlySet<string>>(new Set());
    pendingByRuntime.set(sdk, store);
  }
  return store;
}

/**
 * Holds an identity Identity Manager just created until the user confirms its
 * recovery key is backed up. The prompt belongs to that identity, so it shows
 * only while that identity is the active one.
 */
export function useNewIdentityBackupPrompt(activeFingerprint: string | null) {
  const tearleads = useTearleads();
  const store = getOrCreatePendingBackupStore(tearleads);
  const fingerprints = useTearleadsStoreSnapshot(store);
  /** Call once a creation resolves, while its identity is the active one. */
  const identityCreated = useCallback(() => {
    const created = tearleads.identity.signingFingerprint;
    if (created) store.set(new Set(store.snapshot).add(created));
  }, [store, tearleads]);
  const confirm = useCallback(() => {
    const pending = new Set(store.snapshot);
    if (activeFingerprint && pending.delete(activeFingerprint)) {
      store.set(pending);
    }
  }, [activeFingerprint, store]);
  return {
    confirm,
    identityCreated,
    pending: activeFingerprint !== null && fingerprints.has(activeFingerprint),
  };
}
