import type {
  FinishDevicePairingOutcome,
  RecoverWithSeedPhraseOptions,
  RecoverWithSeedPhraseOutcome,
  Tearleads,
} from "@tearleads/client-sdk";
import { useMemo } from "react";
import { createMemoryStore, type MemoryStore } from "../../utils/memoryStore";
import { useTearleads } from "../sdk/TearleadsProvider";
import { useTearleadsStoreSnapshot } from "../sdk/useTearleadsSubscription";
import type { GenerateKeyOptions } from "./localIdentityGeneration";
import type { DestroyKeyOptions } from "./useDestroyKey";
import type { CompleteDevicePairingOptions } from "./useDevicePairingAndRecoveryActions";

export interface SwitchIdentityOptions {
  readonly allowDuringAccountDeletion?: boolean | undefined;
}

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
 * local cleanup lock is active for this SDK runtime so lower-layer, provider,
 * shell, and tray surfaces refuse identity changes until it settles.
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

/** Synchronous check for whether account deletion locks identity changes. */
function isAccountDeletionLocked(sdk: Tearleads): boolean {
  return lockStoreByRuntime.get(sdk)?.snapshot ?? false;
}

/** True while account deletion or post-delete cleanup locks identity changes. */
export function useAccountDeletionLocked(): boolean {
  return useTearleadsStoreSnapshot(
    getOrCreateAccountDeletionLockStore(useTearleads()),
  );
}

interface RawIdentityProviderActions {
  readonly completeDevicePairing: (
    pairingId: string,
    signingFingerprint: string,
    options?: CompleteDevicePairingOptions,
  ) => Promise<FinishDevicePairingOutcome>;
  readonly createIdentity: () => Promise<boolean>;
  readonly destroyKey: (
    signingFingerprint: string,
    options?: DestroyKeyOptions,
  ) => Promise<boolean>;
  readonly generateKey: (options?: GenerateKeyOptions) => Promise<boolean>;
  readonly generatingKey: boolean;
  readonly identityDestroyed: boolean;
  readonly recoverWithSeedPhrase: (
    seedPhrase: string,
    options?: RecoverWithSeedPhraseOptions,
  ) => Promise<RecoverWithSeedPhraseOutcome>;
  readonly restoreSeedPhrase: (seedPhrase: string) => Promise<void>;
  readonly switchIdentity: (signingFingerprint: string) => Promise<boolean>;
}

/**
 * Enforces the account-deletion lock at the IdentityProvider boundary for every
 * identity-mutating action, exempting only explicit deletion-flow destroy and
 * switch-back calls.
 */
function guardIdentityActionsForAccountDeletion(
  tearleads: Tearleads,
  actions: RawIdentityProviderActions,
) {
  return {
    completeDevicePairing: async (
      pairingId: string,
      signingFingerprint: string,
      options?: CompleteDevicePairingOptions,
    ): Promise<FinishDevicePairingOutcome> =>
      isAccountDeletionLocked(tearleads)
        ? {
            reason: "Finish account deletion cleanup before pairing a device.",
            status: "unavailable",
          }
        : actions.completeDevicePairing(pairingId, signingFingerprint, options),
    createIdentity: async (): Promise<boolean> =>
      isAccountDeletionLocked(tearleads) ? false : actions.createIdentity(),
    destroyKey: async (
      signingFingerprint: string,
      options?: DestroyKeyOptions,
    ): Promise<boolean> =>
      isAccountDeletionLocked(tearleads) && !options?.allowDuringAccountDeletion
        ? false
        : actions.destroyKey(signingFingerprint, options),
    generateKey: async (options?: GenerateKeyOptions): Promise<boolean> =>
      isAccountDeletionLocked(tearleads) ? false : actions.generateKey(options),
    generatingKey: actions.generatingKey,
    identityDestroyed: actions.identityDestroyed,
    recoverWithSeedPhrase: async (
      seedPhrase: string,
      options?: RecoverWithSeedPhraseOptions,
    ): Promise<RecoverWithSeedPhraseOutcome> =>
      isAccountDeletionLocked(tearleads)
        ? {
            reason:
              "Finish account deletion cleanup before recovering an account.",
            status: "unavailable",
          }
        : actions.recoverWithSeedPhrase(seedPhrase, options),
    restoreSeedPhrase: async (seedPhrase: string): Promise<void> => {
      if (isAccountDeletionLocked(tearleads)) {
        throw new Error(
          "Finish account deletion cleanup before restoring a recovery key.",
        );
      }
      return actions.restoreSeedPhrase(seedPhrase);
    },
    switchIdentity: async (
      signingFingerprint: string,
      options?: SwitchIdentityOptions,
    ): Promise<boolean> =>
      isAccountDeletionLocked(tearleads) && !options?.allowDuringAccountDeletion
        ? false
        : actions.switchIdentity(signingFingerprint),
  };
}

export function useGuardedIdentityActions(
  tearleads: Tearleads,
  actions: RawIdentityProviderActions,
) {
  return useMemo(
    () => guardIdentityActionsForAccountDeletion(tearleads, actions),
    [actions, tearleads],
  );
}
