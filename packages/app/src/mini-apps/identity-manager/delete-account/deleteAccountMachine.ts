import type {
  AccountDeletionStatus,
  DeleteAccountResult,
} from "@tearleads/client-sdk/engine-workflows";

/**
 * Explicit state machine for authenticated account deletion and post-delete
 * local/native cleanup.
 *
 * Every async phase carries a monotonic `requestId` so a stale response from a
 * superseded request cannot overwrite a newer state. Ambiguous deletion errors
 * (dropped connection / revoked session before response) enter `outcome-unknown`
 * rather than falsely telling the user their account was not deleted. Once
 * deletion is confirmed (`cleaning-local` -> `local-cleanup-failed` | `deleted`),
 * `signed-out` is ignored so local cleanup can retry without re-calling
 * `DELETE /auth/account`, while `deleting` records any concurrent sign-out and
 * replays it if a definite server refusal arrives.
 */
export type DeleteAccountState =
  | { readonly status: "signed-out" }
  | {
      readonly pendingActionError: string | null;
      readonly requestId: number;
      readonly status: "loading-status";
    }
  | { readonly message: string; readonly status: "load-error" }
  | {
      readonly acknowledgedNativeSubscription: boolean;
      readonly actionError: string | null;
      readonly confirmationOpen: boolean;
      readonly deletionStatus: AccountDeletionStatus;
      readonly status: "ready";
    }
  | {
      readonly acknowledgedNativeSubscription: boolean;
      readonly deletionStatus: AccountDeletionStatus;
      readonly requestId: number;
      readonly signedOutDuringDelete: boolean;
      readonly signingFingerprint: string;
      readonly status: "deleting";
    }
  | {
      readonly checkingRequestId: number | null;
      readonly deletionStatus: AccountDeletionStatus;
      readonly message: string;
      readonly signingFingerprint: string;
      readonly status: "outcome-unknown";
    }
  | {
      readonly requestId: number;
      readonly result: DeleteAccountResult;
      readonly signingFingerprint: string;
      readonly status: "cleaning-local";
    }
  | {
      readonly message: string;
      readonly result: DeleteAccountResult;
      readonly signingFingerprint: string;
      readonly status: "local-cleanup-failed";
    }
  | {
      readonly result: DeleteAccountResult;
      readonly status: "deleted";
      readonly warnings: readonly string[];
      readonly wasLastIdentity: boolean;
    };

export type DeleteAccountEvent =
  | { readonly type: "signed-out" }
  | {
      readonly pendingActionError?: string | null | undefined;
      readonly requestId: number;
      readonly type: "load-started";
    }
  | {
      readonly deletionStatus: AccountDeletionStatus;
      readonly requestId: number;
      readonly type: "load-succeeded";
    }
  | {
      readonly message: string;
      readonly requestId: number;
      readonly type: "load-failed";
    }
  | {
      readonly acknowledged: boolean;
      readonly type: "toggle-native-acknowledgement";
    }
  | { readonly type: "open-confirmation" }
  | { readonly type: "close-confirmation" }
  | {
      readonly requestId: number;
      readonly signingFingerprint: string;
      readonly type: "delete-started";
    }
  | {
      readonly keepConfirmationOpen: boolean;
      readonly message: string;
      readonly requestId: number;
      readonly requireTwoFactor?: boolean | undefined;
      readonly signedOut?: boolean | undefined;
      readonly type: "delete-failed";
    }
  | {
      readonly message: string;
      readonly requestId: number;
      readonly type: "delete-outcome-unknown";
    }
  | {
      readonly requestId: number;
      readonly result: DeleteAccountResult;
      readonly type: "delete-succeeded";
    }
  | { readonly requestId: number; readonly type: "check-outcome-started" }
  | {
      readonly requestId: number;
      readonly result: DeleteAccountResult;
      readonly type: "check-outcome-confirmed-deleted";
    }
  | {
      readonly message: string;
      readonly reloadRequestId: number | null;
      readonly requestId: number;
      readonly type: "check-outcome-still-alive";
    }
  | {
      readonly message: string;
      readonly requestId: number;
      readonly type: "check-outcome-inconclusive";
    }
  | {
      readonly requestId: number;
      readonly type: "local-cleanup-succeeded";
      readonly warnings: readonly string[];
      readonly wasLastIdentity: boolean;
    }
  | {
      readonly message: string;
      readonly requestId: number;
      readonly type: "local-cleanup-failed";
    }
  | { readonly requestId: number; readonly type: "retry-local-cleanup" }
  | { readonly type: "reset" };

export const INITIAL_DELETE_ACCOUNT_STATE: DeleteAccountState = {
  status: "signed-out",
};

export function canProceedWithAccountDeletion(
  deletionStatus: AccountDeletionStatus,
  acknowledgedNativeSubscription: boolean,
): boolean {
  if (!deletionStatus.canDelete) {
    return false;
  }
  return (
    !deletionStatus.personalBilling.hasActiveNativeSubscription ||
    acknowledgedNativeSubscription
  );
}

/**
 * True whenever identity switching, creation, or logout must be blocked so a
 * pending deletion, outcome verification, or local cleanup cannot collide with
 * another live identity on this device.
 */
export function isDeleteAccountLocked(state: DeleteAccountState): boolean {
  return (
    state.status === "deleting" ||
    state.status === "outcome-unknown" ||
    state.status === "cleaning-local" ||
    state.status === "local-cleanup-failed"
  );
}

function matchesRequest<
  S extends "cleaning-local" | "deleting" | "loading-status",
>(
  state: DeleteAccountState,
  status: S,
  requestId: number,
): state is Extract<DeleteAccountState, { status: S }> {
  return state.status === status && state.requestId === requestId;
}

function transitionSignedOut(state: DeleteAccountState): DeleteAccountState {
  if (state.status === "deleting") {
    return state.signedOutDuringDelete
      ? state
      : { ...state, signedOutDuringDelete: true };
  }
  if (
    state.status === "outcome-unknown" ||
    state.status === "cleaning-local" ||
    state.status === "local-cleanup-failed" ||
    state.status === "deleted"
  ) {
    return state;
  }
  return INITIAL_DELETE_ACCOUNT_STATE;
}

function transitionLoadSettlement(
  state: DeleteAccountState,
  event: Extract<
    DeleteAccountEvent,
    { type: "load-failed" | "load-succeeded" }
  >,
): DeleteAccountState {
  if (!matchesRequest(state, "loading-status", event.requestId)) {
    return state;
  }
  if (event.type === "load-failed") {
    return { message: event.message, status: "load-error" };
  }
  return {
    acknowledgedNativeSubscription: false,
    actionError: state.pendingActionError,
    confirmationOpen: false,
    deletionStatus: event.deletionStatus,
    status: "ready",
  };
}

function transitionReadyCommand(
  state: DeleteAccountState,
  event: Extract<
    DeleteAccountEvent,
    {
      type:
        | "close-confirmation"
        | "delete-started"
        | "open-confirmation"
        | "toggle-native-acknowledgement";
    }
  >,
): DeleteAccountState {
  if (state.status !== "ready") {
    return state;
  }
  if (event.type === "toggle-native-acknowledgement") {
    return {
      ...state,
      acknowledgedNativeSubscription: event.acknowledged,
      actionError: null,
    };
  }
  if (event.type === "close-confirmation") {
    return state.confirmationOpen
      ? { ...state, actionError: null, confirmationOpen: false }
      : state;
  }
  if (
    !canProceedWithAccountDeletion(
      state.deletionStatus,
      state.acknowledgedNativeSubscription,
    )
  ) {
    return state;
  }
  if (event.type === "open-confirmation") {
    return { ...state, actionError: null, confirmationOpen: true };
  }
  if (!state.confirmationOpen) {
    return state;
  }
  return {
    acknowledgedNativeSubscription: state.acknowledgedNativeSubscription,
    deletionStatus: state.deletionStatus,
    requestId: event.requestId,
    signedOutDuringDelete: false,
    signingFingerprint: event.signingFingerprint,
    status: "deleting",
  };
}

function transitionDeleteSettlement(
  state: DeleteAccountState,
  event: Extract<
    DeleteAccountEvent,
    {
      type: "delete-failed" | "delete-outcome-unknown" | "delete-succeeded";
    }
  >,
): DeleteAccountState {
  if (!matchesRequest(state, "deleting", event.requestId)) {
    return state;
  }
  if (event.type === "delete-outcome-unknown") {
    return {
      checkingRequestId: null,
      deletionStatus: state.deletionStatus,
      message: event.message,
      signingFingerprint: state.signingFingerprint,
      status: "outcome-unknown",
    };
  }
  if (event.type === "delete-failed") {
    if (state.signedOutDuringDelete || event.signedOut) {
      return INITIAL_DELETE_ACCOUNT_STATE;
    }
    return {
      acknowledgedNativeSubscription: state.acknowledgedNativeSubscription,
      actionError: event.message,
      confirmationOpen: event.keepConfirmationOpen,
      deletionStatus: event.requireTwoFactor
        ? { ...state.deletionStatus, requiresTwoFactor: true }
        : state.deletionStatus,
      status: "ready",
    };
  }
  return {
    requestId: event.requestId,
    result: event.result,
    signingFingerprint: state.signingFingerprint,
    status: "cleaning-local",
  };
}

function transitionOutcomeCheck(
  state: DeleteAccountState,
  event: Extract<
    DeleteAccountEvent,
    {
      type:
        | "check-outcome-confirmed-deleted"
        | "check-outcome-inconclusive"
        | "check-outcome-started"
        | "check-outcome-still-alive";
    }
  >,
): DeleteAccountState {
  if (state.status !== "outcome-unknown") {
    return state;
  }
  if (event.type === "check-outcome-started") {
    return state.checkingRequestId === null
      ? { ...state, checkingRequestId: event.requestId }
      : state;
  }
  if (state.checkingRequestId !== event.requestId) {
    return state;
  }
  if (event.type === "check-outcome-confirmed-deleted") {
    return {
      requestId: event.requestId,
      result: event.result,
      signingFingerprint: state.signingFingerprint,
      status: "cleaning-local",
    };
  }
  if (event.type === "check-outcome-still-alive") {
    return event.reloadRequestId === null
      ? INITIAL_DELETE_ACCOUNT_STATE
      : {
          pendingActionError: event.message,
          requestId: event.reloadRequestId,
          status: "loading-status",
        };
  }
  return {
    ...state,
    checkingRequestId: null,
    message: event.message,
  };
}

function transitionLocalCleanupSettlement(
  state: DeleteAccountState,
  event: Extract<
    DeleteAccountEvent,
    { type: "local-cleanup-failed" | "local-cleanup-succeeded" }
  >,
): DeleteAccountState {
  if (!matchesRequest(state, "cleaning-local", event.requestId)) {
    return state;
  }
  if (event.type === "local-cleanup-failed") {
    return {
      message: event.message,
      result: state.result,
      signingFingerprint: state.signingFingerprint,
      status: "local-cleanup-failed",
    };
  }
  return {
    result: state.result,
    status: "deleted",
    warnings: event.warnings,
    wasLastIdentity: event.wasLastIdentity,
  };
}

function assertNeverEvent(event: never): never {
  throw new Error(`Unhandled delete-account event: ${JSON.stringify(event)}`);
}

export function transitionDeleteAccount(
  state: DeleteAccountState,
  event: DeleteAccountEvent,
): DeleteAccountState {
  switch (event.type) {
    case "signed-out":
      return transitionSignedOut(state);
    case "load-started":
      return isDeleteAccountLocked(state)
        ? state
        : {
            pendingActionError: event.pendingActionError ?? null,
            requestId: event.requestId,
            status: "loading-status",
          };
    case "load-succeeded":
    case "load-failed":
      return transitionLoadSettlement(state, event);
    case "toggle-native-acknowledgement":
    case "open-confirmation":
    case "close-confirmation":
    case "delete-started":
      return transitionReadyCommand(state, event);
    case "delete-failed":
    case "delete-outcome-unknown":
    case "delete-succeeded":
      return transitionDeleteSettlement(state, event);
    case "check-outcome-started":
    case "check-outcome-confirmed-deleted":
    case "check-outcome-still-alive":
    case "check-outcome-inconclusive":
      return transitionOutcomeCheck(state, event);
    case "local-cleanup-succeeded":
    case "local-cleanup-failed":
      return transitionLocalCleanupSettlement(state, event);
    case "retry-local-cleanup":
      return state.status === "local-cleanup-failed"
        ? {
            requestId: event.requestId,
            result: state.result,
            signingFingerprint: state.signingFingerprint,
            status: "cleaning-local",
          }
        : state;
    case "reset":
      return state.status === "deleted" ? INITIAL_DELETE_ACCOUNT_STATE : state;
    default:
      return assertNeverEvent(event);
  }
}
