import type { StartedDevicePairing } from "@tearleads/client-sdk";

export type PairThisDeviceState =
  | { readonly request: symbol; readonly status: "starting" }
  | {
      readonly copied: boolean;
      readonly pairing: StartedDevicePairing;
      readonly status: "awaiting-approval";
    }
  | {
      readonly pairing: StartedDevicePairing;
      readonly request: symbol;
      readonly signingFingerprint: string;
      readonly status: "completing";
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
    case "complete-failed":
      return isMatchingRequest(state, "completing", event.request)
        ? { message: event.message, status: "error" }
        : state;
    default:
      return event satisfies never;
  }
}
