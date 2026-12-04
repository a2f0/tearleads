import type { DevicePairingCandidate } from "@tearleads/client-sdk";

export type ApproveDevicePairingState =
  | { readonly status: "entering"; readonly error: string | null }
  | { readonly status: "fetching"; readonly request: symbol }
  | {
      readonly status: "confirming";
      readonly candidate: DevicePairingCandidate;
      readonly error: string | null;
    }
  | {
      readonly status: "approving";
      readonly candidate: DevicePairingCandidate;
      readonly request: symbol;
    }
  | { readonly status: "approved"; readonly deviceId: string };

export type ApproveDevicePairingEvent =
  | { readonly type: "reset" }
  | { readonly type: "inspect"; readonly request: symbol }
  | {
      readonly type: "inspected";
      readonly request: symbol;
      readonly candidate: DevicePairingCandidate;
    }
  | {
      readonly type: "inspect-failed";
      readonly request: symbol;
      readonly message: string;
    }
  | { readonly type: "approve"; readonly request: symbol }
  | {
      readonly type: "approved";
      readonly request: symbol;
      readonly deviceId: string;
    }
  | {
      readonly type: "approve-failed";
      readonly request: symbol;
      readonly message: string;
    };

export const INITIAL_APPROVE_DEVICE_PAIRING_STATE: ApproveDevicePairingState = {
  error: null,
  status: "entering",
};

function transitionFetching(
  state: Extract<ApproveDevicePairingState, { readonly status: "fetching" }>,
  event: ApproveDevicePairingEvent,
): ApproveDevicePairingState {
  if (event.type === "inspected" && state.request === event.request) {
    return { candidate: event.candidate, error: null, status: "confirming" };
  }
  if (event.type === "inspect-failed" && state.request === event.request) {
    return { error: event.message, status: "entering" };
  }
  return state;
}

function transitionApproving(
  state: Extract<ApproveDevicePairingState, { readonly status: "approving" }>,
  event: ApproveDevicePairingEvent,
): ApproveDevicePairingState {
  if (event.type === "approved" && state.request === event.request) {
    return { deviceId: event.deviceId, status: "approved" };
  }
  if (event.type === "approve-failed" && state.request === event.request) {
    return {
      candidate: state.candidate,
      error: event.message,
      status: "confirming",
    };
  }
  return state;
}

export function transitionApproveDevicePairing(
  state: ApproveDevicePairingState,
  event: ApproveDevicePairingEvent,
): ApproveDevicePairingState {
  if (event.type === "reset") return INITIAL_APPROVE_DEVICE_PAIRING_STATE;
  if (state.status === "entering" && event.type === "inspect") {
    return { request: event.request, status: "fetching" };
  }
  if (state.status === "fetching") return transitionFetching(state, event);
  if (state.status === "confirming" && event.type === "approve") {
    return {
      candidate: state.candidate,
      request: event.request,
      status: "approving",
    };
  }
  if (state.status === "approving") return transitionApproving(state, event);
  return state;
}
