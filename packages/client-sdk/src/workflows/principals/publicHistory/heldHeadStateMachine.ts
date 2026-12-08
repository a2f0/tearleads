import { CoreHeldHeadStatus, HeldHeadEventKind } from "@tearleads/core";
import { getRustSubsystemsClient } from "../../../data/shared/rustClient";

/**
 * Whether one public history attempt may name a held head state, and whether
 * it did. Backed by `tearleads-client`.
 */
export type HeldHeadState =
  | { readonly status: "disabled" }
  | { readonly status: "eligible" }
  | { readonly status: "heldSent" };

export type HeldHeadEvent =
  | { readonly type: "heldLoaded" }
  | { readonly type: "heldMissing" };

export function initialHeldHeadState(allowed: boolean): HeldHeadState {
  return allowed ? { status: "eligible" } : { status: "disabled" };
}

function toProtoStatus(state: HeldHeadState): CoreHeldHeadStatus {
  switch (state.status) {
    case "disabled":
      return CoreHeldHeadStatus.DISABLED;
    case "eligible":
      return CoreHeldHeadStatus.ELIGIBLE;
    case "heldSent":
      return CoreHeldHeadStatus.HELD_SENT;
  }
}

/** Only an eligible attempt moves; every other state ignores both events. */
export function transitionHeldHeadState(
  state: HeldHeadState,
  event: HeldHeadEvent,
): HeldHeadState {
  const response = getRustSubsystemsClient().transitionHeldHead({
    eventKind:
      event.type === "heldLoaded"
        ? HeldHeadEventKind.HELD_LOADED
        : HeldHeadEventKind.HELD_MISSING,
    status: toProtoStatus(state),
  });
  if (!response.changed) return state;
  switch (response.status) {
    case CoreHeldHeadStatus.DISABLED:
      return { status: "disabled" };
    case CoreHeldHeadStatus.ELIGIBLE:
      return { status: "eligible" };
    case CoreHeldHeadStatus.HELD_SENT:
      return { status: "heldSent" };
    default:
      throw new Error(
        `@tearleads/core returned unexpected HeldHeadStatus: ${String(response.status)}`,
      );
  }
}
