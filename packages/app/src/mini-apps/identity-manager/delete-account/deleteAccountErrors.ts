import type { Tearleads } from "@tearleads/client-sdk";
import {
  AccountDeletionRequestError,
  getAccountDeletionStatus,
} from "@tearleads/client-sdk/engine-workflows";
import { ACCOUNT_DELETE_ERROR_CODES } from "@tearleads/validators/response";
import { SignInDatabaseUnavailableError } from "../../../providers/crypto/CryptoSessionProvider";
import type { DeleteAccountStore } from "./deleteAccountRuntime";

function errorHasName(error: unknown, name: string): boolean {
  return error instanceof Error && error.name === name;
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
    if (error.status === 429) {
      return "Too many requests. Wait a moment and try again.";
    }
    return "Could not load account deletion details. Try again shortly.";
  }
  return "Could not load account deletion details. Check your connection and try again.";
}

type RefusedClassification = Extract<
  AccountDeletionFailureClassification,
  { kind: "refused" }
>;

function refusal(
  message: string,
  keepConfirmationOpen: boolean,
  refreshStatus: boolean,
  requireTwoFactor?: true,
): RefusedClassification {
  return {
    keepConfirmationOpen,
    kind: "refused",
    message,
    refreshStatus,
    ...(requireTwoFactor ? { requireTwoFactor } : {}),
  };
}

const ACCOUNT_DELETE_REFUSALS: Readonly<Record<string, RefusedClassification>> =
  {
    [ACCOUNT_DELETE_ERROR_CODES.twoFactorRequired]: refusal(
      "Enter a two-factor authenticator code or recovery code to confirm deletion.",
      true,
      false,
      true,
    ),
    [ACCOUNT_DELETE_ERROR_CODES.twoFactorInvalid]: refusal(
      "That two-factor code did not match or was already used. Try again.",
      true,
      false,
    ),
    [ACCOUNT_DELETE_ERROR_CODES.twoFactorLocked]: refusal(
      "Too many incorrect two-factor codes. Wait 15 minutes, then try again.",
      true,
      false,
    ),
    [ACCOUNT_DELETE_ERROR_CODES.nativeSubscriptionAcknowledgementRequired]:
      refusal(
        "Confirm that you understand your App Store or Google Play subscription must be cancelled separately before deleting your account.",
        false,
        true,
      ),
    [ACCOUNT_DELETE_ERROR_CODES.rootForbidden]: refusal(
      "Platform operators cannot self-delete while assigned to the operator administration group.",
      false,
      true,
    ),
    [ACCOUNT_DELETE_ERROR_CODES.soleAdminSharedOrganization]: refusal(
      "Transfer administration or remove other members from blocking organizations before deleting your account.",
      false,
      true,
    ),
    [ACCOUNT_DELETE_ERROR_CODES.stripeCancellationFailed]: refusal(
      "Could not cancel your active subscription with the billing provider. Your account was not deleted. Try again shortly.",
      false,
      false,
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
  if (mapped) return mapped;
  if (
    error.status === null ||
    error.status < 400 ||
    error.status >= 500 ||
    (error.status === 401 && error.code === null)
  ) {
    return { kind: "outcome-unknown", message: OUTCOME_UNKNOWN_MESSAGE };
  }
  const message =
    error.status === 429
      ? "Too many requests. Wait a moment and try again."
      : "Could not delete your account right now. Review your account details and try again.";
  return {
    keepConfirmationOpen: true,
    kind: "refused",
    message,
    refreshStatus: false,
  };
}

export function handleConfirmDeleteError(input: {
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
  const settled = input.store.dispatch({
    keepConfirmationOpen: failure.keepConfirmationOpen,
    message: failure.message,
    requestId: input.requestId,
    ...(failure.requireTwoFactor ? { requireTwoFactor: true } : {}),
    type: "delete-failed",
  });
  if (failure.refreshStatus && settled.status === "ready") {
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

const STILL_ALIVE_MESSAGES: Readonly<
  Record<string, { readonly reloading: string; readonly signedOut: string }>
> = {
  AccountSuspendedError: {
    reloading:
      "Your account was not deleted, but it is suspended. Contact support to restore access.",
    signedOut:
      "Your account was not deleted, but it is suspended. Contact support to restore access.",
  },
  TwoFactorLoginError: {
    reloading: "Your account was not deleted. Review details and try again.",
    signedOut: "Your account was not deleted. Log in to try again.",
  },
};

export async function handleOutcomeCheckError(input: {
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
      result: null,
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
  const stillAliveMessages =
    input.error instanceof Error
      ? STILL_ALIVE_MESSAGES[input.error.name]
      : undefined;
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
