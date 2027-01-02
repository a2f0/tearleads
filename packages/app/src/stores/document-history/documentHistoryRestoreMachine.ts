import { getRustSliceViewModelClient } from "@tearleads/app-domain/utils/rustViewModels";
import {
  DocHistoryRestoreEventKind,
  DocHistoryRestoreStatus,
} from "@tearleads/core";

/**
 * Restoring the version on screen, tagged with the request that started it.
 *
 * - `idle`: nothing asked.
 * - `confirming`: the user asked to restore stop `index` and must confirm.
 *   `versionTime` is the version's time as shown when they asked, which the
 *   confirmation names for as long as it is open.
 * - `restoring`: the write is in flight.
 * - `refused`: the last restore did not persist (the document could not be
 *   written, or the request was superseded).
 * - `attachments_partial`: text/fields restored, but one or more missing
 *   attachments from that stop could not be recovered.
 */
export type DocumentHistoryRestoreState =
  | { readonly status: "idle" }
  | {
      readonly index: number;
      readonly status: "confirming";
      /** Null when the time was not known yet. */
      readonly versionTime: string | null;
    }
  | {
      readonly index: number;
      readonly run: number;
      readonly status: "restoring";
    }
  | { readonly status: "refused" }
  | {
      readonly failedCount: number;
      readonly status: "attachments_partial";
    };

export type DocumentHistoryRestoreEvent =
  | {
      readonly index: number;
      readonly type: "requested";
      readonly versionTime: string | null;
    }
  | { readonly type: "cancelled" }
  | { readonly run: number; readonly type: "confirmed" }
  | {
      readonly failedAttachments?: number;
      readonly restored: boolean;
      readonly run: number;
      readonly type: "finished";
    }
  /** The user moved to another stop: a refusal or warning no longer describes it. */
  | { readonly type: "stop-changed" };

export const IDLE_DOCUMENT_HISTORY_RESTORE: DocumentHistoryRestoreState = {
  status: "idle",
};

const RESTORE_STATUS: Readonly<
  Record<DocumentHistoryRestoreState["status"], DocHistoryRestoreStatus>
> = {
  attachments_partial: DocHistoryRestoreStatus.ATTACHMENTS_PARTIAL,
  confirming: DocHistoryRestoreStatus.CONFIRMING,
  idle: DocHistoryRestoreStatus.IDLE,
  refused: DocHistoryRestoreStatus.REFUSED,
  restoring: DocHistoryRestoreStatus.RESTORING,
};

const RESTORE_EVENT_KIND: Readonly<
  Record<DocumentHistoryRestoreEvent["type"], DocHistoryRestoreEventKind>
> = {
  cancelled: DocHistoryRestoreEventKind.CANCELLED,
  confirmed: DocHistoryRestoreEventKind.CONFIRMED,
  finished: DocHistoryRestoreEventKind.FINISHED,
  requested: DocHistoryRestoreEventKind.REQUESTED,
  "stop-changed": DocHistoryRestoreEventKind.STOP_CHANGED,
};

function encodeRestoreState(state: DocumentHistoryRestoreState) {
  return {
    currentFailedCount:
      state.status === "attachments_partial" ? state.failedCount : 0,
    currentIndex: "index" in state ? state.index : 0,
    currentRun: "run" in state ? state.run : 0,
    currentVersionTime:
      state.status === "confirming"
        ? (state.versionTime ?? undefined)
        : undefined,
    status: RESTORE_STATUS[state.status],
  };
}

function encodeRestoreEvent(event: DocumentHistoryRestoreEvent) {
  return {
    eventFailedAttachments:
      event.type === "finished" ? event.failedAttachments : undefined,
    eventIndex: "index" in event ? event.index : 0,
    eventKind: RESTORE_EVENT_KIND[event.type],
    eventRestored: event.type === "finished" && event.restored,
    eventRun: "run" in event ? event.run : 0,
    eventVersionTime:
      event.type === "requested" ? (event.versionTime ?? undefined) : undefined,
  };
}

/**
 * Pure transition backed by `tearleads-viewmodels`; returns the same reference
 * for ignored events. Only the current run may finish a restore, and a restore
 * in flight cannot be cancelled or replaced.
 */
export function transitionDocumentHistoryRestore(
  state: DocumentHistoryRestoreState,
  event: DocumentHistoryRestoreEvent,
): DocumentHistoryRestoreState {
  const response =
    getRustSliceViewModelClient().transitionDocumentHistoryRestore({
      ...encodeRestoreState(state),
      ...encodeRestoreEvent(event),
    });
  if (!response.changed) {
    return state;
  }
  switch (response.status) {
    case DocHistoryRestoreStatus.IDLE:
      return IDLE_DOCUMENT_HISTORY_RESTORE;
    case DocHistoryRestoreStatus.CONFIRMING:
      return {
        index: response.index,
        status: "confirming",
        versionTime: response.versionTime ?? null,
      };
    case DocHistoryRestoreStatus.RESTORING:
      return {
        index: response.index,
        run: response.run,
        status: "restoring",
      };
    case DocHistoryRestoreStatus.REFUSED:
      return { status: "refused" };
    case DocHistoryRestoreStatus.ATTACHMENTS_PARTIAL:
      return {
        failedCount: response.failedCount,
        status: "attachments_partial",
      };
    default:
      throw new Error(
        `Unexpected document history restore status: ${response.status}`,
      );
  }
}
