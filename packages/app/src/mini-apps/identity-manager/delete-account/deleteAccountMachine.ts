import type {
  AccountDeletionStatus,
  DeleteAccountResult,
} from "@tearleads/client-sdk/engine-workflows";

/**
 * Explicit state machine for authenticated account deletion and post-delete
 * local/native cleanup.
 *
 * Every async phase carries a monotonic `requestId` so a stale response from a
 * superseded request cannot overwrite a newer state. Once server deletion
 * completes (`cleaning-local` -> `local-cleanup-failed` | `deleted`), the flow
 * stays mounted and ignores `signed-out` transitions triggered by the deletion
 * itself, so local wipe can retry cleanly without re-calling `DELETE /auth/account`
 * and the user sees a clear permanent-deletion receipt rather than a sign-in prompt.
 */
export type DeleteAccountState =
  | { readonly status: "signed-out" }
  | { readonly requestId: number; readonly status: "loading-status" }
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
      readonly signingFingerprint: string;
      readonly status: "deleting";
      readonly wasLastIdentity: boolean;
    }
  | {
      readonly requestId: number;
      readonly result: DeleteAccountResult;
      readonly signingFingerprint: string;
      readonly status: "cleaning-local";
      readonly wasLastIdentity: boolean;
    }
  | {
      readonly message: string;
      readonly result: DeleteAccountResult;
      readonly signingFingerprint: string;
      readonly status: "local-cleanup-failed";
      readonly wasLastIdentity: boolean;
    }
  | {
      readonly result: DeleteAccountResult;
      readonly status: "deleted";
      readonly warnings: readonly string[];
      readonly wasLastIdentity: boolean;
    };

export type DeleteAccountEvent =
  | { readonly type: "signed-out" }
  | { readonly requestId: number; readonly type: "load-started" }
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
      readonly wasLastIdentity: boolean;
    }
  | {
      readonly keepConfirmationOpen: boolean;
      readonly message: string;
      readonly requestId: number;
      readonly requireTwoFactor?: boolean | undefined;
      readonly type: "delete-failed";
    }
  | {
      readonly requestId: number;
      readonly result: DeleteAccountResult;
      readonly type: "delete-succeeded";
    }
  | {
      readonly requestId: number;
      readonly type: "local-cleanup-succeeded";
      readonly warnings: readonly string[];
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

export function isDeleteAccountBusy(state: DeleteAccountState): boolean {
  return state.status === "deleting" || state.status === "cleaning-local";
}

function isProtectedFromSignOut(state: DeleteAccountState): boolean {
  return (
    state.status === "deleting" ||
    state.status === "cleaning-local" ||
    state.status === "local-cleanup-failed" ||
    state.status === "deleted"
  );
}

function isProtectedFromLoad(state: DeleteAccountState): boolean {
  return (
    state.status === "deleting" ||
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
    actionError: null,
    confirmationOpen: false,
    deletionStatus: event.deletionStatus,
    status: "ready",
  };
}

function transitionOpenConfirmation(
  state: DeleteAccountState,
): DeleteAccountState {
  if (
    state.status !== "ready" ||
    !canProceedWithAccountDeletion(
      state.deletionStatus,
      state.acknowledgedNativeSubscription,
    )
  ) {
    return state;
  }
  return { ...state, actionError: null, confirmationOpen: true };
}

function transitionDeleteStarted(
  state: DeleteAccountState,
  event: Extract<DeleteAccountEvent, { type: "delete-started" }>,
): DeleteAccountState {
  if (
    state.status !== "ready" ||
    !state.confirmationOpen ||
    !canProceedWithAccountDeletion(
      state.deletionStatus,
      state.acknowledgedNativeSubscription,
    )
  ) {
    return state;
  }
  return {
    acknowledgedNativeSubscription: state.acknowledgedNativeSubscription,
    deletionStatus: state.deletionStatus,
    requestId: event.requestId,
    signingFingerprint: event.signingFingerprint,
    status: "deleting",
    wasLastIdentity: event.wasLastIdentity,
  };
}

function transitionDeleteSettlement(
  state: DeleteAccountState,
  event: Extract<
    DeleteAccountEvent,
    { type: "delete-failed" | "delete-succeeded" }
  >,
): DeleteAccountState {
  if (!matchesRequest(state, "deleting", event.requestId)) {
    return state;
  }
  if (event.type === "delete-failed") {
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
    wasLastIdentity: state.wasLastIdentity,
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
      wasLastIdentity: state.wasLastIdentity,
    };
  }
  return {
    result: state.result,
    status: "deleted",
    warnings: event.warnings,
    wasLastIdentity: state.wasLastIdentity,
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
      return isProtectedFromSignOut(state)
        ? state
        : INITIAL_DELETE_ACCOUNT_STATE;
    case "load-started":
      return isProtectedFromLoad(state)
        ? state
        : { requestId: event.requestId, status: "loading-status" };
    case "load-succeeded":
    case "load-failed":
      return transitionLoadSettlement(state, event);
    case "toggle-native-acknowledgement":
      return state.status === "ready"
        ? {
            ...state,
            acknowledgedNativeSubscription: event.acknowledged,
            actionError: null,
          }
        : state;
    case "open-confirmation":
      return transitionOpenConfirmation(state);
    case "close-confirmation":
      return state.status === "ready" && state.confirmationOpen
        ? { ...state, actionError: null, confirmationOpen: false }
        : state;
    case "delete-started":
      return transitionDeleteStarted(state, event);
    case "delete-failed":
    case "delete-succeeded":
      return transitionDeleteSettlement(state, event);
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
            wasLastIdentity: state.wasLastIdentity,
          }
        : state;
    case "reset":
      return state.status === "deleted" ? INITIAL_DELETE_ACCOUNT_STATE : state;
    default:
      return assertNeverEvent(event);
  }
}
