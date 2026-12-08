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

function encodeRestoreState(state: DocumentHistoryRestoreState): {
  currentFailedCount: number;
  currentIndex: number;
  currentRun: number;
  currentVersionTime: string | undefined;
  status: DocHistoryRestoreStatus;
} {
  switch (state.status) {
    case "idle":
      return {
        currentFailedCount: 0,
        currentIndex: 0,
        currentRun: 0,
        currentVersionTime: undefined,
        status: DocHistoryRestoreStatus.IDLE,
      };
    case "confirming":
      return {
        currentFailedCount: 0,
        currentIndex: state.index,
        currentRun: 0,
        currentVersionTime: state.versionTime ?? undefined,
        status: DocHistoryRestoreStatus.CONFIRMING,
      };
    case "restoring":
      return {
        currentFailedCount: 0,
        currentIndex: state.index,
        currentRun: state.run,
        currentVersionTime: undefined,
        status: DocHistoryRestoreStatus.RESTORING,
      };
    case "refused":
      return {
        currentFailedCount: 0,
        currentIndex: 0,
        currentRun: 0,
        currentVersionTime: undefined,
        status: DocHistoryRestoreStatus.REFUSED,
      };
    case "attachments_partial":
      return {
        currentFailedCount: state.failedCount,
        currentIndex: 0,
        currentRun: 0,
        currentVersionTime: undefined,
        status: DocHistoryRestoreStatus.ATTACHMENTS_PARTIAL,
      };
  }
}

function encodeRestoreEvent(event: DocumentHistoryRestoreEvent): {
  eventFailedAttachments: number | undefined;
  eventIndex: number;
  eventKind: DocHistoryRestoreEventKind;
  eventRestored: boolean;
  eventRun: number;
  eventVersionTime: string | undefined;
} {
  const base = {
    eventFailedAttachments: undefined,
    eventIndex: 0,
    eventRestored: false,
    eventRun: 0,
    eventVersionTime: undefined,
  };
  switch (event.type) {
    case "requested":
      return {
        ...base,
        eventIndex: event.index,
        eventKind: DocHistoryRestoreEventKind.REQUESTED,
        eventVersionTime: event.versionTime ?? undefined,
      };
    case "cancelled":
      return { ...base, eventKind: DocHistoryRestoreEventKind.CANCELLED };
    case "confirmed":
      return {
        ...base,
        eventKind: DocHistoryRestoreEventKind.CONFIRMED,
        eventRun: event.run,
      };
    case "finished":
      return {
        ...base,
        eventFailedAttachments: event.failedAttachments,
        eventKind: DocHistoryRestoreEventKind.FINISHED,
        eventRestored: event.restored,
        eventRun: event.run,
      };
    case "stop-changed":
      return { ...base, eventKind: DocHistoryRestoreEventKind.STOP_CHANGED };
  }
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
