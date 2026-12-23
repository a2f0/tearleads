import type { Tearleads } from "@tearleads/client-sdk";
import { useCallback } from "react";
import { useTearleads } from "../../../providers/sdk/TearleadsProvider";
import { useTearleadsStoreSnapshot } from "../../../providers/sdk/useTearleadsSubscription";
import {
  createMemoryStore,
  type MemoryStore,
} from "../../../utils/memoryStore";
import {
  INITIAL_RECOVERY_CODES_STATE,
  type RecoveryCodesEvent,
  type RecoveryCodesState,
  transitionRecoveryCodes,
} from "./recoveryCodesMachine";

interface RecoveryCodesStore
  extends Omit<MemoryStore<RecoveryCodesState>, "set"> {
  /** Runs a request that answers with new codes, and keeps them. */
  issue(request: () => Promise<readonly string[]>): Promise<void>;
  saved(change: number): void;
  /** Runs a request that turns two-factor off, and its codes with it. */
  turnOff(request: () => Promise<unknown>): Promise<void>;
}

function createRecoveryCodesStore(
  identity: Tearleads["identity"],
): RecoveryCodesStore {
  const store = createMemoryStore(INITIAL_RECOVERY_CODES_STATE);
  const dispatch = (event: RecoveryCodesEvent) =>
    store.set(transitionRecoveryCodes(store.snapshot, event));
  let started = 0;
  // Never unsubscribed: the store lives as long as the identity's SDK, and the
  // codes must go with the identity while no window shows them, too.
  identity.subscribe(() =>
    dispatch({
      fingerprint: identity.signingFingerprint,
      type: "identity-changed",
    }),
  );
  return {
    async issue(request) {
      const change = ++started;
      const fingerprint = identity.signingFingerprint;
      const recoveryCodes = await request();
      // The answer may come after a lock or a switch.
      if (fingerprint && fingerprint === identity.signingFingerprint) {
        dispatch({ change, fingerprint, recoveryCodes, type: "issued" });
      }
    },
    saved: (change) => dispatch({ change, type: "saved" }),
    get snapshot() {
      return store.snapshot;
    },
    subscribe: store.subscribe,
    async turnOff(request) {
      const change = ++started;
      await request();
      dispatch({ change, type: "voided" });
    },
  };
}

/**
 * One store per SDK instance: a sign-out unmounts the panel, and Identity
 * Manager may be closed. Memory only, so that codes are never written down
 * anywhere but where the person puts them.
 */
const storeByRuntime = new WeakMap<Tearleads, RecoveryCodesStore>();

export function getOrCreateRecoveryCodesStore(
  sdk: Tearleads,
): RecoveryCodesStore {
  let store = storeByRuntime.get(sdk);
  if (!store) {
    store = createRecoveryCodesStore(sdk.identity);
    storeByRuntime.set(sdk, store);
  }
  return store;
}

/** The active identity's new recovery codes, until the person saved them. */
export function useUnsavedRecoveryCodes(): {
  readonly confirmSaved: () => void;
  readonly recoveryCodes: readonly string[] | null;
} {
  const store = getOrCreateRecoveryCodesStore(useTearleads());
  const state = useTearleadsStoreSnapshot(store);
  const { change } = state;
  const confirmSaved = useCallback(() => store.saved(change), [change, store]);
  return {
    confirmSaved,
    recoveryCodes: state.status === "unsaved" ? state.recoveryCodes : null,
  };
}
