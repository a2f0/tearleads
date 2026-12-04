import type { TwoFactorLoginErrorCode } from "@tearleads/client-sdk";

export type PendingTwoFactorRestore =
  | { readonly mode: "login" }
  | { readonly mode: "recover"; readonly passphrase: string };

export type RecoveryKeyRestoreState =
  | { readonly status: "idle" }
  | { readonly request: symbol; readonly status: "restoring" }
  | { readonly request: symbol; readonly status: "draining" }
  | {
      readonly pending: PendingTwoFactorRestore;
      readonly prompt: TwoFactorLoginErrorCode;
      readonly status: "awaiting-two-factor";
    }
  | {
      readonly pending: PendingTwoFactorRestore;
      readonly prompt: TwoFactorLoginErrorCode;
      readonly request: symbol;
      readonly status: "verifying-two-factor";
    };

export type RecoveryKeyRestoreEvent =
  | { readonly request: symbol; readonly type: "start" }
  | {
      readonly pending: PendingTwoFactorRestore;
      readonly prompt: TwoFactorLoginErrorCode;
      readonly request: symbol;
      readonly type: "require-two-factor";
    }
  | { readonly request: symbol; readonly type: "submit-two-factor" }
  | { readonly request: symbol; readonly type: "finish" }
  | { readonly request: symbol; readonly type: "retry-two-factor" }
  | { readonly type: "reset" };

export const INITIAL_RECOVERY_KEY_RESTORE_STATE: RecoveryKeyRestoreState = {
  status: "idle",
};

function matchesActiveRequest(
  state: RecoveryKeyRestoreState,
  request: symbol,
): state is Extract<
  RecoveryKeyRestoreState,
  { readonly status: "restoring" | "verifying-two-factor" }
> {
  return (
    (state.status === "restoring" || state.status === "verifying-two-factor") &&
    state.request === request
  );
}

function resetRecoveryKeyRestoreState(
  state: RecoveryKeyRestoreState,
): RecoveryKeyRestoreState {
  // Resetting while a request is in flight moves to `draining` so late
  // results/errors are ignored while `busy` stays true until settlement.
  if (state.status === "restoring" || state.status === "verifying-two-factor") {
    return { request: state.request, status: "draining" };
  }
  return state.status === "draining"
    ? state
    : INITIAL_RECOVERY_KEY_RESTORE_STATE;
}

export function transitionRecoveryKeyRestore(
  state: RecoveryKeyRestoreState,
  event: RecoveryKeyRestoreEvent,
): RecoveryKeyRestoreState {
  switch (event.type) {
    case "reset":
      return resetRecoveryKeyRestoreState(state);
    case "start":
      return state.status === "idle" || state.status === "awaiting-two-factor"
        ? { request: event.request, status: "restoring" }
        : state;
    case "submit-two-factor":
      return state.status === "awaiting-two-factor"
        ? {
            pending: state.pending,
            prompt: state.prompt,
            request: event.request,
            status: "verifying-two-factor",
          }
        : state;
    case "require-two-factor":
      return matchesActiveRequest(state, event.request)
        ? {
            pending: event.pending,
            prompt: event.prompt,
            status: "awaiting-two-factor",
          }
        : state;
    case "retry-two-factor":
      return state.status === "verifying-two-factor" &&
        state.request === event.request
        ? {
            pending: state.pending,
            prompt: state.prompt,
            status: "awaiting-two-factor",
          }
        : state;
    case "finish":
      return "request" in state && state.request === event.request
        ? INITIAL_RECOVERY_KEY_RESTORE_STATE
        : state;
  }
}
