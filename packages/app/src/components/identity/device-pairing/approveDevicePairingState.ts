import type { DevicePairingCandidate } from "@tearleads/client-sdk";
import {
  type DeviceDescriptorDraft,
  draftFromDescriptor,
} from "../device-descriptor/deviceDescriptorText";

export type ApproveDevicePairingState =
  | {
      readonly autoScan: boolean;
      readonly error: string | null;
      readonly status: "entering";
    }
  | { readonly status: "fetching"; readonly request: symbol }
  | {
      readonly status: "confirming";
      readonly candidate: DevicePairingCandidate;
      /** What the user confirms: the candidate's report until they edit it. */
      readonly descriptor: DeviceDescriptorDraft;
      /** The name the user is giving the device, as typed. */
      readonly label: string;
      readonly error: string | null;
    }
  | {
      readonly status: "approving";
      readonly candidate: DevicePairingCandidate;
      readonly descriptor: DeviceDescriptorDraft;
      readonly label: string;
      readonly request: symbol;
    }
  | {
      readonly status: "approved";
      readonly deviceId: string;
      /** Why the user's correction of the descriptor may not have been saved. */
      readonly descriptorError?: string | undefined;
    };

export type ApproveDevicePairingEvent =
  | { readonly type: "back" }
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
  | {
      readonly type: "edit-descriptor";
      readonly descriptor: DeviceDescriptorDraft;
    }
  | { readonly type: "edit-label"; readonly label: string }
  | { readonly type: "approve"; readonly request: symbol }
  | {
      readonly type: "approved";
      readonly request: symbol;
      readonly deviceId: string;
      readonly descriptorError?: string | undefined;
    }
  | {
      readonly type: "approve-failed";
      readonly request: symbol;
      readonly message: string;
    };

export const INITIAL_APPROVE_DEVICE_PAIRING_STATE: ApproveDevicePairingState = {
  autoScan: true,
  error: null,
  status: "entering",
};

function transitionFetching(
  state: Extract<ApproveDevicePairingState, { readonly status: "fetching" }>,
  event: ApproveDevicePairingEvent,
): ApproveDevicePairingState {
  if (event.type === "inspected" && state.request === event.request) {
    return {
      candidate: event.candidate,
      descriptor: draftFromDescriptor(event.candidate.reportedDescriptor),
      error: null,
      label: "",
      status: "confirming",
    };
  }
  if (event.type === "inspect-failed" && state.request === event.request) {
    return { autoScan: false, error: event.message, status: "entering" };
  }
  return state;
}

function transitionApproving(
  state: Extract<ApproveDevicePairingState, { readonly status: "approving" }>,
  event: ApproveDevicePairingEvent,
): ApproveDevicePairingState {
  if (event.type === "approved" && state.request === event.request) {
    return {
      descriptorError: event.descriptorError,
      deviceId: event.deviceId,
      status: "approved",
    };
  }
  if (event.type === "approve-failed" && state.request === event.request) {
    return {
      candidate: state.candidate,
      descriptor: state.descriptor,
      error: event.message,
      label: state.label,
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
  if (state.status === "confirming" && event.type === "back") {
    return { autoScan: false, error: null, status: "entering" };
  }
  if (state.status === "entering" && event.type === "inspect") {
    return { request: event.request, status: "fetching" };
  }
  if (state.status === "fetching") return transitionFetching(state, event);
  if (state.status === "confirming" && event.type === "edit-descriptor") {
    return { ...state, descriptor: event.descriptor };
  }
  if (state.status === "confirming" && event.type === "edit-label") {
    return { ...state, label: event.label };
  }
  if (state.status === "confirming" && event.type === "approve") {
    return {
      candidate: state.candidate,
      descriptor: state.descriptor,
      label: state.label,
      request: event.request,
      status: "approving",
    };
  }
  if (state.status === "approving") return transitionApproving(state, event);
  return state;
}
