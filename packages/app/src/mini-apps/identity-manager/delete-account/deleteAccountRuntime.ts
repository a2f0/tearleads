import type {
  LocalKeyring,
  PurchasesCapability,
  Tearleads,
} from "@tearleads/client-sdk";
import { setAccountDeletionLocked } from "../../../providers/identity/accountDeletionLock";
import type { LocalIdentitySummary } from "../../../providers/identity/localIdentityRegistry";
import {
  type DestroyKeyOptions,
  KEYCHAIN_LOCKED_DESTROY_ERROR,
} from "../../../providers/identity/useDestroyKey";
import {
  createHostLocalKeyring,
  getBrowserStorage,
} from "../../../providers/local-keyring/localKeyringLockSupport";
import { appLocalKeyringScopes } from "../../../providers/local-keyring/localKeyringScopes";
import { createMemoryStore } from "../../../utils/memoryStore";
import {
  type DeleteAccountEvent,
  type DeleteAccountState,
  INITIAL_DELETE_ACCOUNT_STATE,
  isDeleteAccountLocked,
  transitionDeleteAccount,
} from "./deleteAccountMachine";

const PURCHASES_RESET_TIMEOUT_MS = 3_000;
const OPERATION_IN_PROGRESS_WIPE_ERROR =
  "Another identity operation is in progress. Retry local cleanup to finish removing keys and data from this device.";
const LOCAL_CLEANUP_FALLBACK_ERROR =
  "Your account was permanently deleted on the server, but local data cleanup on this device did not finish. Retry local cleanup to remove remaining keys and files.";
const USER_FACING_WIPE_ERRORS = new Set([
  KEYCHAIN_LOCKED_DESTROY_ERROR,
  OPERATION_IN_PROGRESS_WIPE_ERROR,
]);

export interface DeleteAccountStore {
  acquireActiveView(): () => void;
  dispatch(event: DeleteAccountEvent): DeleteAccountState;
  nextRequestId(): number;
  readonly snapshot: DeleteAccountState;
  subscribe(listener: () => void): () => void;
}

const storeByRuntime = new WeakMap<Tearleads, DeleteAccountStore>();

/**
 * Keeps deletion, outcome-unknown, and local-cleanup retry state across window
 * close/reopen for a given SDK runtime without persisting sensitive state.
 */
export function getOrCreateDeleteAccountStore(
  sdk: Tearleads,
): DeleteAccountStore {
  let existing = storeByRuntime.get(sdk);
  if (existing) return existing;
  const memory = createMemoryStore(INITIAL_DELETE_ACCOUNT_STATE);
  let lastRequestId = 0;
  let activeViewCount = 0;
  const dispatch = (event: DeleteAccountEvent): DeleteAccountState => {
    const next = transitionDeleteAccount(memory.snapshot, event);
    if (next !== memory.snapshot) {
      memory.set(next);
      setAccountDeletionLocked(sdk, isDeleteAccountLocked(next));
    }
    return memory.snapshot;
  };
  existing = {
    acquireActiveView() {
      activeViewCount += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        activeViewCount = Math.max(0, activeViewCount - 1);
        if (activeViewCount === 0) dispatch({ type: "view-hidden" });
      };
    },
    dispatch,
    nextRequestId() {
      lastRequestId += 1;
      return lastRequestId;
    },
    get snapshot() {
      return memory.snapshot;
    },
    subscribe: memory.subscribe,
  };
  storeByRuntime.set(sdk, existing);
  return existing;
}

export function isConfirmedLastIdentity(
  wipedFingerprint: string,
  activeFingerprint: string | null,
  identities: readonly LocalIdentitySummary[],
  settledUnlockedAndSoleNamespace: boolean,
): boolean {
  return (
    settledUnlockedAndSoleNamespace &&
    (activeFingerprint === null || activeFingerprint === wipedFingerprint) &&
    !identities.some((item) => item.signingFingerprint !== wipedFingerprint)
  );
}

export function dispatchLocalWipeFailure(
  store: DeleteAccountStore,
  requestId: number,
  error: unknown,
  logError: (message: string, error: unknown) => void,
): void {
  logError("Local cleanup failed after account deletion", error);
  const message =
    error instanceof Error && USER_FACING_WIPE_ERRORS.has(error.message)
      ? error.message
      : LOCAL_CLEANUP_FALLBACK_ERROR;
  store.dispatch({ message, requestId, type: "local-cleanup-failed" });
}

export function markOutcomeInconclusive(
  store: DeleteAccountStore,
  requestId: number,
  message: string,
): void {
  store.dispatch({ message, requestId, type: "check-outcome-inconclusive" });
}

export function beginOutcomeCheck(store: DeleteAccountStore) {
  const current = store.snapshot;
  if (
    current.status !== "outcome-unknown" ||
    current.checkingRequestId !== null
  )
    return null;
  const requestId = store.nextRequestId();
  const started = store.dispatch({ requestId, type: "check-outcome-started" });
  return started.status === "outcome-unknown" &&
    started.checkingRequestId === requestId
    ? { current, requestId }
    : null;
}

export async function clearAppKeyringSessions(input: {
  readonly createLocalKeyring: (() => LocalKeyring) | undefined;
  readonly localIdentityNamespace: string | null;
}): Promise<void> {
  const keyring = createHostLocalKeyring({
    createLocalKeyring: input.createLocalKeyring,
    storage: getBrowserStorage(),
  });
  if (!keyring) return;
  try {
    for (const scope of appLocalKeyringScopes(input.localIdentityNamespace)) {
      await keyring.deleteSession(scope);
    }
  } finally {
    keyring.close?.();
  }
}

async function resetPurchasesBounded(
  purchases: PurchasesCapability,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.resolve(purchases.reset()),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, PURCHASES_RESET_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export interface LocalAccountWipeInput {
  readonly canConfirmLastIdentity: (
    remainingFromPersistence: readonly LocalIdentitySummary[] | null,
  ) => boolean;
  readonly clearAllKeyringSessions?: (() => Promise<void>) | undefined;
  readonly clearBackgroundSyncProfile: (() => Promise<void>) | undefined;
  readonly clearNativeCache: (() => Promise<void>) | undefined;
  readonly clearSessions: () => void;
  readonly destroyKey: (
    signingFingerprint: string,
    options?: DestroyKeyOptions,
  ) => Promise<boolean>;
  readonly isKeyringLocked: () => boolean;
  readonly logError: (message: string, error: unknown) => void;
  readonly purchases: PurchasesCapability | null;
  readonly requirePersistenceRemovalForLastIdentity: boolean;
  readonly shouldResetPurchases: boolean;
  readonly signingFingerprint: string;
}

export interface LocalAccountWipeResult {
  readonly warnings: readonly string[];
  readonly wasLastIdentity: boolean;
}

async function runPreDestroyNativeCleanup(
  input: LocalAccountWipeInput,
  warnings: string[],
): Promise<void> {
  if (input.shouldResetPurchases && input.purchases) {
    try {
      await resetPurchasesBounded(input.purchases);
    } catch (error: unknown) {
      input.logError(
        "Failed to reset purchases state after account deletion",
        error,
      );
    }
  }
  if (input.canConfirmLastIdentity(null) && input.clearBackgroundSyncProfile) {
    try {
      await input.clearBackgroundSyncProfile();
    } catch (error: unknown) {
      input.logError("Failed to clear background sync profile", error);
      warnings.push(
        "Could not clear native background sync settings automatically.",
      );
    }
  }
}

export async function runLocalAccountWipe(
  input: LocalAccountWipeInput,
): Promise<LocalAccountWipeResult> {
  if (input.isKeyringLocked()) {
    throw new Error(KEYCHAIN_LOCKED_DESTROY_ERROR);
  }
  const warnings: string[] = [];
  input.clearSessions();
  await runPreDestroyNativeCleanup(input, warnings);

  let remainingFromPersistence: readonly LocalIdentitySummary[] | null = null;
  const destroyed = await input.destroyKey(input.signingFingerprint, {
    allowDuringAccountDeletion: true,
    onRemainingIdentities: (identities) => {
      remainingFromPersistence = identities;
    },
  });
  if (!destroyed) {
    throw new Error(OPERATION_IN_PROGRESS_WIPE_ERROR);
  }

  // Decide whether this was the last identity on the device from the
  // authoritative post-remove registry (and settled, unlocked, sole-namespace
  // state): clearNativeCache wipes all engines and OS wrapping keys, so clear
  // shared app keyring manifests first so a new identity can open SQLite.
  const canConfirm =
    !input.isKeyringLocked() &&
    (!input.requirePersistenceRemovalForLastIdentity ||
      remainingFromPersistence !== null);
  const wasLastIdentity =
    canConfirm && input.canConfirmLastIdentity(remainingFromPersistence);
  if (wasLastIdentity) {
    await input.clearAllKeyringSessions?.();
    if (input.clearNativeCache) {
      try {
        await input.clearNativeCache();
      } catch (error: unknown) {
        input.logError(
          "Failed to clear native cache after account deletion",
          error,
        );
        warnings.push(
          "Some native app data or keys could not be cleared automatically. Choose Start fresh to finish resetting this device.",
        );
      }
    }
  }

  return { warnings, wasLastIdentity };
}
