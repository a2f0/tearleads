import { getRustRuntimeViewModelClient } from "@tearleads/app-domain/utils/rustViewModels";
import {
  DeviceResetGateEventKind,
  DeviceResetGateStatus,
} from "@tearleads/core";

/**
 * Whether the page may render the app. It waits for the app-pages lock before
 * mounting it ("joining"), holds it back while it wipes for a reset, and stops
 * at a notice when another page reset or is resetting the device.
 */
export type DeviceResetGateState =
  | { readonly status: "joining" }
  | { readonly status: "ready" }
  | { readonly status: "resetting" }
  | { readonly status: "failed"; readonly message: string }
  | { readonly status: "reset-elsewhere" };

export type DeviceResetGateEvent =
  | { readonly type: "page-lock-held"; readonly resetRequested: boolean }
  | { readonly type: "reset-completed" }
  | { readonly type: "reset-failed"; readonly message: string };

function toProtoStatus(state: DeviceResetGateState): DeviceResetGateStatus {
  switch (state.status) {
    case "joining":
      return DeviceResetGateStatus.JOINING;
    case "ready":
      return DeviceResetGateStatus.READY;
    case "resetting":
      return DeviceResetGateStatus.RESETTING;
    case "failed":
      return DeviceResetGateStatus.FAILED;
    case "reset-elsewhere":
      return DeviceResetGateStatus.RESET_ELSEWHERE;
  }
}

function toProtoEvent(event: DeviceResetGateEvent): DeviceResetGateEventKind {
  switch (event.type) {
    case "page-lock-held":
      return DeviceResetGateEventKind.PAGE_LOCK_HELD;
    case "reset-completed":
      return DeviceResetGateEventKind.RESET_COMPLETED;
    case "reset-failed":
      return DeviceResetGateEventKind.RESET_FAILED;
  }
}

// Leaving a failure (retry) or the notice of a reset made elsewhere reloads
// the page instead of transitioning, as does another page's reset reaching a
// ready one. Backed by `tearleads-viewmodels`.
export function transitionDeviceResetGate(
  state: DeviceResetGateState,
  event: DeviceResetGateEvent,
): DeviceResetGateState {
  const response = getRustRuntimeViewModelClient().transitionDeviceResetGate({
    currentMessage: state.status === "failed" ? state.message : "",
    eventKind: toProtoEvent(event),
    eventMessage: event.type === "reset-failed" ? event.message : "",
    resetRequested:
      event.type === "page-lock-held" ? event.resetRequested : false,
    status: toProtoStatus(state),
  });
  if (!response.changed) return state;
  switch (response.status) {
    case DeviceResetGateStatus.JOINING:
      return { status: "joining" };
    case DeviceResetGateStatus.READY:
      return { status: "ready" };
    case DeviceResetGateStatus.RESETTING:
      return { status: "resetting" };
    case DeviceResetGateStatus.FAILED:
      return { message: response.message, status: "failed" };
    case DeviceResetGateStatus.RESET_ELSEWHERE:
      return { status: "reset-elsewhere" };
    default:
      throw new Error(
        `@tearleads/core returned unexpected DeviceResetGateStatus: ${String(response.status)}`,
      );
  }
}
