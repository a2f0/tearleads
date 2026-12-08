import {
  HeldCopyCheckEventKind,
  HeldCopyCheckStatus,
  HeldCopyFinishResult,
} from "@tearleads/core";
import { getRustSubsystemsClient } from "../../../../data/shared/rustClient";

/**
 * One slot's held-copy check, backed by `tearleads-client`.
 */
export interface HeldCopy {
  readonly blobStore: object;
  readonly contentSha256: string;
  readonly storageKey: string;
}

export type HeldCopyUnavailableReason = "missing" | "damaged";

export type HeldCopyCheck =
  | {
      readonly status: "checking";
      readonly attempt: number;
      readonly copy: HeldCopy;
    }
  | { readonly status: "verified"; readonly copy: HeldCopy }
  | {
      readonly status: "unavailable";
      readonly copy: HeldCopy;
      readonly reason: HeldCopyUnavailableReason;
    };

export type HeldCopyCheckEvent =
  | {
      readonly type: "checkStarted";
      readonly attempt: number;
      readonly copy: HeldCopy;
    }
  | {
      readonly type: "checkFinished";
      readonly attempt: number;
      readonly result: "present" | HeldCopyUnavailableReason;
    }
  | { readonly type: "checkAbandoned"; readonly attempt: number }
  | { readonly type: "copyWritten"; readonly copy: HeldCopy };

export function sameHeldCopy(left: HeldCopy, right: HeldCopy): boolean {
  return (
    left.blobStore === right.blobStore &&
    left.storageKey === right.storageKey &&
    left.contentSha256 === right.contentSha256
  );
}

function toProtoStatus(state: HeldCopyCheck | undefined): HeldCopyCheckStatus {
  if (!state) return HeldCopyCheckStatus.UNCHECKED;
  switch (state.status) {
    case "checking":
      return HeldCopyCheckStatus.CHECKING;
    case "verified":
      return HeldCopyCheckStatus.VERIFIED;
    case "unavailable":
      return HeldCopyCheckStatus.UNAVAILABLE;
  }
}

function toProtoFinishResult(
  result: "present" | HeldCopyUnavailableReason,
): HeldCopyFinishResult {
  switch (result) {
    case "present":
      return HeldCopyFinishResult.PRESENT;
    case "missing":
      return HeldCopyFinishResult.MISSING;
    case "damaged":
      return HeldCopyFinishResult.DAMAGED;
  }
}

function toProtoEvent(event: HeldCopyCheckEvent): HeldCopyCheckEventKind {
  switch (event.type) {
    case "checkStarted":
      return HeldCopyCheckEventKind.CHECK_STARTED;
    case "checkFinished":
      return HeldCopyCheckEventKind.CHECK_FINISHED;
    case "checkAbandoned":
      return HeldCopyCheckEventKind.CHECK_ABANDONED;
    case "copyWritten":
      return HeldCopyCheckEventKind.COPY_WRITTEN;
  }
}

function resolveHeldCopy(
  useEventCopy: boolean,
  current: HeldCopyCheck | undefined,
  event: HeldCopyCheckEvent,
): HeldCopy | undefined {
  if (
    useEventCopy &&
    (event.type === "checkStarted" || event.type === "copyWritten")
  ) {
    return event.copy;
  }
  return current?.copy;
}

function decodeHeldCopyCheck(
  status: HeldCopyCheckStatus,
  attempt: number,
  reason: HeldCopyFinishResult,
  copy: HeldCopy | undefined,
): HeldCopyCheck | undefined {
  switch (status) {
    case HeldCopyCheckStatus.UNCHECKED:
      return undefined;
    case HeldCopyCheckStatus.CHECKING:
      if (!copy) throw new Error("Missing HeldCopy for checking state");
      return { attempt, copy, status: "checking" };
    case HeldCopyCheckStatus.VERIFIED:
      if (!copy) throw new Error("Missing HeldCopy for verified state");
      return { copy, status: "verified" };
    case HeldCopyCheckStatus.UNAVAILABLE:
      if (!copy) throw new Error("Missing HeldCopy for unavailable state");
      return {
        copy,
        reason: reason === HeldCopyFinishResult.MISSING ? "missing" : "damaged",
        status: "unavailable",
      };
    default:
      throw new Error(
        `@tearleads/core returned unexpected HeldCopyCheckStatus: ${String(status)}`,
      );
  }
}

/** Pure; `undefined` is a slot whose copy has not been checked. */
export function transitionHeldCopyCheck(
  current: HeldCopyCheck | undefined,
  event: HeldCopyCheckEvent,
): HeldCopyCheck | undefined {
  const response = getRustSubsystemsClient().transitionHeldCopyCheck({
    currentAttempt: current?.status === "checking" ? current.attempt : 0,
    currentReason:
      current?.status === "unavailable"
        ? toProtoFinishResult(current.reason)
        : HeldCopyFinishResult.UNSPECIFIED,
    eventAttempt: event.type === "copyWritten" ? 0 : event.attempt,
    eventKind: toProtoEvent(event),
    finishResult:
      event.type === "checkFinished"
        ? toProtoFinishResult(event.result)
        : HeldCopyFinishResult.UNSPECIFIED,
    sameCopy:
      current !== undefined &&
      event.type === "checkStarted" &&
      sameHeldCopy(current.copy, event.copy),
    status: toProtoStatus(current),
  });
  if (!response.changed) return current;
  return decodeHeldCopyCheck(
    response.status,
    response.attempt,
    response.reason,
    resolveHeldCopy(response.useEventCopy, current, event),
  );
}
