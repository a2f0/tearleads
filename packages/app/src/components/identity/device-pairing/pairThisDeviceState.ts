import type {
  SessionTwoFactorCode,
  StartedDevicePairing,
  TwoFactorLoginErrorCode,
} from "@tearleads/client-sdk";

export type PairThisDeviceState =
  | { readonly request: symbol; readonly status: "starting" }
  | {
      readonly copied: boolean;
      readonly pairing: StartedDevicePairing;
      readonly status: "awaiting-approval";
    }
  | {
      readonly message: string;
      readonly pairing: StartedDevicePairing;
      readonly prompt: TwoFactorLoginErrorCode;
      readonly signingFingerprint: string;
      readonly status: "awaiting-two-factor";
    }
  | {
      readonly pairing: StartedDevicePairing;
      readonly request: symbol;
      readonly signingFingerprint: string;
      readonly status: "completing";
      readonly twoFactor?: SessionTwoFactorCode | undefined;
    }
  | { readonly message: string; readonly status: "expired" }
  | { readonly message: string; readonly status: "error" };

export type PairThisDeviceEvent =
  | { readonly request: symbol; readonly type: "start" }
  | {
      readonly pairing: StartedDevicePairing;
      readonly request: symbol;
      readonly type: "started";
    }
  | {
      readonly message: string;
      readonly request: symbol;
      readonly type: "start-failed";
    }
  | { readonly pairingId: string; readonly type: "copied" }
  | {
      readonly pairingId: string;
      readonly request: symbol;
      readonly signingFingerprint: string;
      readonly type: "approved";
    }
  | {
      readonly message: string;
      readonly pairingId: string;
      readonly type: "poll-failed";
    }
  | {
      readonly message: string;
      readonly pairingId: string;
      readonly type: "expired";
    }
  | {
      readonly message: string;
      readonly prompt: TwoFactorLoginErrorCode;
      readonly request: symbol;
      readonly type: "two-factor-required";
    }
  | {
      readonly request: symbol;
      readonly twoFactor: SessionTwoFactorCode;
      readonly type: "submit-two-factor";
    }
  | {
      readonly message: string;
      readonly request: symbol;
      readonly type: "complete-failed";
    };

export function createInitialPairThisDeviceState(
  request: symbol,
): PairThisDeviceState {
  return { request, status: "starting" };
}

function isMatchingAwaiting(
  state: PairThisDeviceState,
  pairingId: string,
): state is Extract<
  PairThisDeviceState,
  { readonly status: "awaiting-approval" }
> {
  return (
    state.status === "awaiting-approval" &&
    state.pairing.pairingId === pairingId
  );
}

function isMatchingRequest(
  state: PairThisDeviceState,
  status: "starting" | "completing",
  request: symbol,
): boolean {
  return state.status === status && state.request === request;
}

function transitionCompletionEvent(
  state: PairThisDeviceState,
  event: Extract<
    PairThisDeviceEvent,
    {
      readonly type:
        | "two-factor-required"
        | "submit-two-factor"
        | "complete-failed";
    }
  >,
): PairThisDeviceState {
  switch (event.type) {
    case "two-factor-required":
      return state.status === "completing" && state.request === event.request
        ? {
            message: event.message,
            pairing: state.pairing,
            prompt: event.prompt,
            signingFingerprint: state.signingFingerprint,
            status: "awaiting-two-factor",
          }
        : state;
    case "submit-two-factor":
      return state.status === "awaiting-two-factor"
        ? {
            pairing: state.pairing,
            request: event.request,
            signingFingerprint: state.signingFingerprint,
            status: "completing",
            twoFactor: event.twoFactor,
          }
        : state;
    case "complete-failed":
      return isMatchingRequest(state, "completing", event.request)
        ? { message: event.message, status: "error" }
        : state;
  }
}

export function transitionPairThisDevice(
  state: PairThisDeviceState,
  event: PairThisDeviceEvent,
): PairThisDeviceState {
  switch (event.type) {
    case "start":
      return { request: event.request, status: "starting" };
    case "started":
      return isMatchingRequest(state, "starting", event.request)
        ? { copied: false, pairing: event.pairing, status: "awaiting-approval" }
        : state;
    case "start-failed":
      return isMatchingRequest(state, "starting", event.request)
        ? { message: event.message, status: "error" }
        : state;
    case "copied":
      return isMatchingAwaiting(state, event.pairingId)
        ? { ...state, copied: true }
        : state;
    case "approved":
      return isMatchingAwaiting(state, event.pairingId)
        ? {
            pairing: state.pairing,
            request: event.request,
            signingFingerprint: event.signingFingerprint,
            status: "completing",
          }
        : state;
    case "poll-failed":
      return isMatchingAwaiting(state, event.pairingId)
        ? { message: event.message, status: "error" }
        : state;
    case "expired":
      return isMatchingAwaiting(state, event.pairingId)
        ? { message: event.message, status: "expired" }
        : state;
    case "two-factor-required":
    case "submit-two-factor":
    case "complete-failed":
      return transitionCompletionEvent(state, event);
  }
}
