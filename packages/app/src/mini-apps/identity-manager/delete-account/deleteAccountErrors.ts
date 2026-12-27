import type {
  AccountDeletionStatus,
  DeleteAccountResult,
  EngineClient,
  PurchasesCapability,
  Tearleads,
} from "@tearleads/client-sdk";
import {
  AccountDeletionRequestError,
  getAccountDeletionStatus,
  loadEngineBillingManagementUrl,
} from "@tearleads/client-sdk/engine-workflows";
import { ACCOUNT_DELETE_ERROR_CODES } from "@tearleads/validators/response";
import { capacitorNativePlatform } from "../../../host/isCapacitor";
import { SignInDatabaseUnavailableError } from "../../../providers/crypto/CryptoSessionProvider";
import { createMemoryStore } from "../../../utils/memoryStore";
import { isSafeHttpsUrl } from "../../../utils/safeHttpsUrl";
import {
  type DeleteAccountEvent,
  type DeleteAccountState,
  INITIAL_DELETE_ACCOUNT_STATE,
  transitionDeleteAccount,
} from "./deleteAccountMachine";

const APPLE_SUBSCRIPTION_MANAGEMENT_URL =
  "https://apps.apple.com/account/subscriptions";
const GOOGLE_PLAY_SUBSCRIPTION_MANAGEMENT_URL =
  "https://play.google.com/store/account/subscriptions";
const PURCHASES_RESET_TIMEOUT_MS = 3_000;

export interface DeleteAccountStore {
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
  if (existing) {
    return existing;
  }
  const memory = createMemoryStore(INITIAL_DELETE_ACCOUNT_STATE);
  let lastRequestId = 0;
  existing = {
    dispatch(event) {
      const next = transitionDeleteAccount(memory.snapshot, event);
      if (next !== memory.snapshot) {
        memory.set(next);
      }
      return memory.snapshot;
    },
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

function errorHasName(error: unknown, name: string): boolean {
  return error instanceof Error && error.name === name;
}

function buildConfirmedDeletionResult(
  deletionStatus: AccountDeletionStatus,
): DeleteAccountResult {
  return {
    deleted: true,
    deletedAt: new Date().toISOString(),
    disabledSharedOrganizationIds: [
      ...deletionStatus.leavingSharedOrganizationIds,
    ],
    personalOrganizationId: deletionStatus.defaultOrganizationId,
    personalOrganizationPurged: true,
    stripeSubscriptionCancelled:
      deletionStatus.personalBilling.canCancelDirectly,
  };
}

export type AccountDeletionFailureClassification =
  | { readonly kind: "outcome-unknown"; readonly message: string }
  | {
      readonly keepConfirmationOpen: boolean;
      readonly kind: "refused";
      readonly message: string;
      readonly refreshStatus: boolean;
      readonly requireTwoFactor?: boolean | undefined;
    };

export function describeAccountDeletionLoadError(error: unknown): string {
  if (error instanceof AccountDeletionRequestError) {
    if (error.status === null) {
      return "Could not reach the server. Check your connection and try again.";
    }
    if (error.status === 401) {
      return "Your session expired. Log in again to review account deletion.";
    }
    return error.message;
  }
  return "Could not load account deletion details. Check your connection and try again.";
}

type RefusedClassification = Extract<
  AccountDeletionFailureClassification,
  { kind: "refused" }
>;

function refusal(
  message: string,
  options: {
    readonly keepConfirmationOpen: boolean;
    readonly refreshStatus: boolean;
    readonly requireTwoFactor?: boolean;
  },
): RefusedClassification {
  return {
    keepConfirmationOpen: options.keepConfirmationOpen,
    kind: "refused",
    message,
    refreshStatus: options.refreshStatus,
    ...(options.requireTwoFactor ? { requireTwoFactor: true } : {}),
  };
}

const ACCOUNT_DELETE_REFUSALS: Readonly<Record<string, RefusedClassification>> =
  {
    [ACCOUNT_DELETE_ERROR_CODES.twoFactorRequired]: refusal(
      "Enter a two-factor authenticator code or recovery code to confirm deletion.",
      {
        keepConfirmationOpen: true,
        refreshStatus: false,
        requireTwoFactor: true,
      },
    ),
    [ACCOUNT_DELETE_ERROR_CODES.twoFactorInvalid]: refusal(
      "That two-factor code did not match or was already used. Try again.",
      { keepConfirmationOpen: true, refreshStatus: false },
    ),
    [ACCOUNT_DELETE_ERROR_CODES.twoFactorLocked]: refusal(
      "Too many incorrect two-factor codes. Wait 15 minutes, then try again.",
      { keepConfirmationOpen: true, refreshStatus: false },
    ),
    [ACCOUNT_DELETE_ERROR_CODES.nativeSubscriptionAcknowledgementRequired]:
      refusal(
        "Confirm that you understand your App Store or Google Play subscription must be cancelled separately before deleting your account.",
        { keepConfirmationOpen: false, refreshStatus: true },
      ),
    [ACCOUNT_DELETE_ERROR_CODES.rootForbidden]: refusal(
      "Platform operators cannot self-delete while assigned to the operator administration group.",
      { keepConfirmationOpen: false, refreshStatus: true },
    ),
    [ACCOUNT_DELETE_ERROR_CODES.soleAdminSharedOrganization]: refusal(
      "Transfer administration or remove other members from blocking organizations before deleting your account.",
      { keepConfirmationOpen: false, refreshStatus: true },
    ),
    [ACCOUNT_DELETE_ERROR_CODES.stripeCancellationFailed]: refusal(
      "Could not cancel your active subscription with the billing provider. Your account was not deleted. Try again shortly.",
      { keepConfirmationOpen: false, refreshStatus: false },
    ),
  };

const OUTCOME_UNKNOWN_MESSAGE =
  "The connection ended before the server confirmed account deletion. Your account may already be deleted. Check status to verify whether deletion completed and finish removing local data from this device.";

export function classifyAccountDeletionError(
  error: unknown,
): AccountDeletionFailureClassification {
  if (!(error instanceof AccountDeletionRequestError)) {
    return { kind: "outcome-unknown", message: OUTCOME_UNKNOWN_MESSAGE };
  }
  const mapped =
    error.code !== null ? ACCOUNT_DELETE_REFUSALS[error.code] : undefined;
  if (mapped) {
    return mapped;
  }
  if (
    error.status === null ||
    error.status >= 500 ||
    (error.status === 401 && error.code === null)
  ) {
    return { kind: "outcome-unknown", message: OUTCOME_UNKNOWN_MESSAGE };
  }
  return {
    keepConfirmationOpen: true,
    kind: "refused",
    message: error.message,
    refreshStatus: false,
  };
}

export function resolveNativeSubscriptionManagementFallbackUrl():
  | string
  | null {
  const platform = capacitorNativePlatform();
  if (platform === "ios") {
    return APPLE_SUBSCRIPTION_MANAGEMENT_URL;
  }
  if (platform === "android") {
    return GOOGLE_PLAY_SUBSCRIPTION_MANAGEMENT_URL;
  }
  return null;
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
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export interface LocalAccountWipeInput {
  readonly canConfirmLastIdentity: () => boolean;
  readonly clearBackgroundSyncProfile: (() => Promise<void>) | undefined;
  readonly clearNativeCache: (() => Promise<void>) | undefined;
  readonly clearSessions: () => void;
  readonly destroyKey: (signingFingerprint: string) => Promise<boolean>;
  readonly logError: (message: string, error: unknown) => void;
  readonly purchases: PurchasesCapability | null;
  readonly signingFingerprint: string;
}

export interface LocalAccountWipeResult {
  readonly warnings: readonly string[];
  readonly wasLastIdentity: boolean;
}

export async function runLocalAccountWipe(
  input: LocalAccountWipeInput,
): Promise<LocalAccountWipeResult> {
  const warnings: string[] = [];
  input.clearSessions();

  if (input.canConfirmLastIdentity() && input.clearBackgroundSyncProfile) {
    try {
      await input.clearBackgroundSyncProfile();
    } catch (error: unknown) {
      input.logError("Failed to clear background sync profile", error);
      warnings.push(
        "Could not clear native background sync settings automatically.",
      );
    }
  }

  if (input.canConfirmLastIdentity() && input.purchases) {
    try {
      await resetPurchasesBounded(input.purchases);
    } catch (error: unknown) {
      input.logError(
        "Failed to reset purchases state after account deletion",
        error,
      );
    }
  }

  const destroyed = await input.destroyKey(input.signingFingerprint);
  if (!destroyed) {
    throw new Error(
      "Another identity operation is in progress. Retry local cleanup to finish removing keys and data from this device.",
    );
  }

  // Decide whether this was the last identity from settled, unlocked live
  // state AFTER destroyKey completes: clearNativeCache wipes all engines and
  // keystores on Capacitor and Electrobun.
  const wasLastIdentity = input.canConfirmLastIdentity();
  if (wasLastIdentity && input.clearNativeCache) {
    try {
      await input.clearNativeCache();
    } catch (error: unknown) {
      input.logError(
        "Failed to clear native cache after account deletion",
        error,
      );
      warnings.push(
        "Could not clear staged native preview files automatically.",
      );
    }
  }

  return { warnings, wasLastIdentity };
}

export async function loadNativeManagementUrl(input: {
  readonly defaultOrganizationId: string;
  readonly engineClient: EngineClient | null;
  readonly tearleads: Pick<Tearleads, "organizations">;
}): Promise<string | null> {
  try {
    const result = input.engineClient
      ? await loadEngineBillingManagementUrl(
          input.engineClient,
          input.defaultOrganizationId,
        )
      : await input.tearleads.organizations.loadBillingManagementUrl(
          input.defaultOrganizationId,
        );
    const url = result?.managementUrl ?? null;
    if (url && isSafeHttpsUrl(url)) {
      return url;
    }
  } catch {
    // Fall back to the platform store subscription management URL when available.
  }
  return resolveNativeSubscriptionManagementFallbackUrl();
}

export function handleConfirmDeleteError(input: {
  readonly canManageSessions: boolean;
  readonly error: unknown;
  readonly loadStatus: (pendingActionError?: string | null) => Promise<void>;
  readonly logError: (message: string, error: unknown) => void;
  readonly requestId: number;
  readonly store: DeleteAccountStore;
}): void {
  input.logError("Account deletion failed", input.error);
  const failure = classifyAccountDeletionError(input.error);
  if (failure.kind === "outcome-unknown") {
    input.store.dispatch({
      message: failure.message,
      requestId: input.requestId,
      type: "delete-outcome-unknown",
    });
    return;
  }
  input.store.dispatch({
    keepConfirmationOpen: failure.keepConfirmationOpen,
    message: failure.message,
    requestId: input.requestId,
    ...(failure.requireTwoFactor ? { requireTwoFactor: true } : {}),
    signedOut: !input.canManageSessions,
    type: "delete-failed",
  });
  if (failure.refreshStatus && input.canManageSessions) {
    void input.loadStatus(failure.message);
  }
}

export async function reloadStatusAfterAliveCheck(input: {
  readonly logError: (message: string, error: unknown) => void;
  readonly message: string;
  readonly requestId: number;
  readonly store: DeleteAccountStore;
  readonly tearleads: Pick<Tearleads, "session">;
}): Promise<void> {
  const reloadRequestId = input.store.nextRequestId();
  const reloaded = input.store.dispatch({
    message: input.message,
    reloadRequestId,
    requestId: input.requestId,
    type: "check-outcome-still-alive",
  });
  if (reloaded.status !== "loading-status") return;
  try {
    const deletionStatus = await getAccountDeletionStatus(input.tearleads);
    input.store.dispatch({
      deletionStatus,
      requestId: reloadRequestId,
      type: "load-succeeded",
    });
  } catch (error: unknown) {
    input.logError(
      "Failed to reload deletion status after verification",
      error,
    );
    input.store.dispatch({
      message: describeAccountDeletionLoadError(error),
      requestId: reloadRequestId,
      type: "load-failed",
    });
  }
}

async function settleStillAliveOutcome(input: {
  readonly logError: (message: string, error: unknown) => void;
  readonly messageWhenReloading: string;
  readonly messageWhenSignedOut: string;
  readonly requestId: number;
  readonly store: DeleteAccountStore;
  readonly tearleads: Pick<Tearleads, "session">;
}): Promise<void> {
  const stillAuthenticated =
    input.tearleads.session.isAuthenticated &&
    input.tearleads.session.authToken !== null;
  if (stillAuthenticated) {
    await reloadStatusAfterAliveCheck({
      logError: input.logError,
      message: input.messageWhenReloading,
      requestId: input.requestId,
      store: input.store,
      tearleads: input.tearleads,
    });
    return;
  }
  input.store.dispatch({
    message: input.messageWhenSignedOut,
    reloadRequestId: null,
    requestId: input.requestId,
    type: "check-outcome-still-alive",
  });
}

export async function handleOutcomeCheckError(input: {
  readonly deletionStatus: AccountDeletionStatus;
  readonly error: unknown;
  readonly executeLocalWipe: (wipe: {
    readonly requestId: number;
    readonly signingFingerprint: string;
  }) => Promise<void>;
  readonly logError: (message: string, error: unknown) => void;
  readonly requestId: number;
  readonly signingFingerprint: string;
  readonly store: DeleteAccountStore;
  readonly tearleads: Pick<Tearleads, "session">;
}): Promise<void> {
  if (errorHasName(input.error, "AccountDeletedError")) {
    const cleaning = input.store.dispatch({
      requestId: input.requestId,
      result: buildConfirmedDeletionResult(input.deletionStatus),
      type: "check-outcome-confirmed-deleted",
    });
    if (cleaning.status === "cleaning-local") {
      await input.executeLocalWipe({
        requestId: input.requestId,
        signingFingerprint: input.signingFingerprint,
      });
    }
    return;
  }
  const stillAliveMessages = errorHasName(input.error, "TwoFactorLoginError")
    ? {
        reloading:
          "Your account was not deleted. Review details and try again.",
        signedOut: "Your account was not deleted. Log in to try again.",
      }
    : errorHasName(input.error, "AccountSuspendedError")
      ? {
          reloading:
            "Your account was not deleted, but it is suspended. Contact support to restore access.",
          signedOut:
            "Your account was not deleted, but it is suspended. Contact support to restore access.",
        }
      : null;
  if (stillAliveMessages) {
    await settleStillAliveOutcome({
      logError: input.logError,
      messageWhenReloading: stillAliveMessages.reloading,
      messageWhenSignedOut: stillAliveMessages.signedOut,
      requestId: input.requestId,
      store: input.store,
      tearleads: input.tearleads,
    });
    return;
  }
  input.logError("Failed to verify account deletion outcome", input.error);
  const message =
    input.error instanceof SignInDatabaseUnavailableError
      ? "This device's local database could not start, so account status could not be checked. Try again or reload."
      : "Could not verify account status. Check your connection and try again.";
  input.store.dispatch({
    message,
    requestId: input.requestId,
    type: "check-outcome-inconclusive",
  });
}
