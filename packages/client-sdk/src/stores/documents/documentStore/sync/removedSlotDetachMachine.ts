import {
  RemovedSlotDetachEventKind,
  RemovedSlotDetachStatus,
} from "@tearleads/core";
import { satisfiesVersionVector } from "@tearleads/loro";
import { getRustSubsystemsClient } from "../../../../data/shared/rustClient";

/**
 * One attachment slot a store saw its document record, backed by
 * `tearleads-client`.
 */
export type RemovedSlotDetachState =
  | { readonly status: "seen" }
  | {
      readonly bindingId: string;
      readonly status: "refused";
      readonly versionVector: string;
    };

export type RemovedSlotDetachEvent =
  | { readonly type: "recorded" }
  | { readonly type: "restored" }
  | {
      readonly bindingId: string;
      readonly type: "detachRefused";
      readonly versionVector: string;
    }
  | { readonly type: "settled" };

const SEEN: RemovedSlotDetachState = { status: "seen" };

function toProtoStatus(
  state: RemovedSlotDetachState | undefined,
): RemovedSlotDetachStatus {
  if (!state) return RemovedSlotDetachStatus.NONE;
  return state.status === "seen"
    ? RemovedSlotDetachStatus.SEEN
    : RemovedSlotDetachStatus.REFUSED;
}

function toProtoEvent(
  event: RemovedSlotDetachEvent,
): RemovedSlotDetachEventKind {
  switch (event.type) {
    case "recorded":
      return RemovedSlotDetachEventKind.RECORDED;
    case "restored":
      return RemovedSlotDetachEventKind.RESTORED;
    case "detachRefused":
      return RemovedSlotDetachEventKind.DETACH_REFUSED;
    case "settled":
      return RemovedSlotDetachEventKind.SETTLED;
  }
}

/** Undefined: the store keeps nothing for the slot. */
export function transitionRemovedSlotDetach(
  state: RemovedSlotDetachState | undefined,
  event: RemovedSlotDetachEvent,
): RemovedSlotDetachState | undefined {
  const response = getRustSubsystemsClient().transitionRemovedSlotDetach({
    currentBindingId: state?.status === "refused" ? state.bindingId : "",
    currentVersionVector:
      state?.status === "refused" ? state.versionVector : "",
    eventBindingId: event.type === "detachRefused" ? event.bindingId : "",
    eventKind: toProtoEvent(event),
    eventVersionVector:
      event.type === "detachRefused" ? event.versionVector : "",
    status: toProtoStatus(state),
  });
  if (!response.changed) return state;
  switch (response.status) {
    case RemovedSlotDetachStatus.NONE:
      return undefined;
    case RemovedSlotDetachStatus.SEEN:
      return SEEN;
    case RemovedSlotDetachStatus.REFUSED:
      return {
        bindingId: response.bindingId,
        status: "refused",
        versionVector: response.versionVector,
      };
    default:
      throw new Error(
        `@tearleads/core returned unexpected RemovedSlotDetachStatus: ${String(response.status)}`,
      );
  }
}

export type RemovedSlotSightingWrite = "forget" | "keep" | "record";

export function removedSlotSightingWrite(
  previous: RemovedSlotDetachState | undefined,
  next: RemovedSlotDetachState | undefined,
  event: RemovedSlotDetachEvent,
): RemovedSlotSightingWrite {
  if (!next) return previous ? "forget" : "keep";
  return previous || event.type === "restored" ? "keep" : "record";
}

export type RemovedSlotDetachStep = "detach" | "settle" | "wait";

function sameVersion(left: string, right: string): boolean {
  return (
    satisfiesVersionVector(left, right) && satisfiesVersionVector(right, left)
  );
}

/** Whether a detach refused at `versionVector` still waits for a newer view. */
export function isRemovedSlotDetachWaiting(
  state: RemovedSlotDetachState | undefined,
  versionVector: string,
): boolean {
  return (
    state?.status === "refused" &&
    sameVersion(state.versionVector, versionVector)
  );
}

/**
 * What a pass owes a slot it may detach, given the binding the server lists
 * for it and the version of the pass's synced view.
 */
export function planRemovedSlotDetach(
  state: RemovedSlotDetachState | undefined,
  binding: { readonly bindingId: string } | undefined,
  versionVector: string,
): RemovedSlotDetachStep {
  if (!binding) return "settle";
  if (
    state?.status === "refused" &&
    state.bindingId === binding.bindingId &&
    isRemovedSlotDetachWaiting(state, versionVector)
  ) {
    return "wait";
  }
  return "detach";
}
