import { getRustSliceViewModelClient } from "@tearleads/app-domain/utils/rustViewModels";
import type { DocumentSummary } from "@tearleads/client-sdk";
import { DocHistoryCopyEventKind, DocHistoryCopyStatus } from "@tearleads/core";

/**
 * Saving the version on screen as a new document, tagged with the request
 * that started it. Every state but `idle` names the stop it is shown on.
 *
 * - `idle`: nothing asked.
 * - `confirming`: the user asked to copy stop `index` and must confirm.
 *   `versionTime` is the version's time as shown when they asked, which the
 *   confirmation names for as long as it is open.
 * - `saving`: the new document is being created. `index` follows the stop on
 *   screen, so the outcome is reported there; it is null while no stop is
 *   shown, as when History reloads.
 * - `saved`: `copy` is the document that was created. A null `index` is an
 *   outcome no stop has shown yet: the next stop shown takes it.
 * - `refused`: the copy was not created: the folder stopped taking it, before
 *   or after it was confirmed, or creating it failed.
 */
export type DocumentHistoryCopyState =
  | { readonly status: "idle" }
  | {
      readonly index: number;
      readonly status: "confirming";
      /** Null when the time was not known yet. */
      readonly versionTime: string | null;
    }
  | {
      readonly index: number | null;
      readonly run: number;
      readonly status: "saving";
    }
  | {
      readonly copy: DocumentSummary;
      readonly index: number | null;
      readonly status: "saved";
    }
  | { readonly index: number | null; readonly status: "refused" };

export type DocumentHistoryCopyEvent =
  | {
      readonly index: number;
      readonly type: "requested";
      readonly versionTime: string | null;
    }
  | { readonly type: "cancelled" }
  | { readonly run: number; readonly type: "confirmed" }
  | {
      /** The document that was created, or null when none was. */
      readonly copy: DocumentSummary | null;
      readonly run: number;
      readonly type: "finished";
    }
  /**
   * The stop the control is showing, or null when it stops showing one (the
   * timeline is gone while History reloads). Sent whenever that changes: a
   * confirmation or an outcome raised on another stop no longer describes
   * this one.
   */
  | { readonly index: number | null; readonly type: "stop-shown" }
  /**
   * The copy stopped being offered for the version on screen: the folder no
   * longer takes it, or the viewer's Me is no longer known. A confirmation
   * that is open must say so rather than vanish and come back.
   */
  | { readonly type: "withdrawn" }
  /**
   * The database or account changed. Whatever was asked, in flight, or
   * reported belonged to the one before: a copy that finishes now is not this
   * scope's to show.
   */
  | { readonly type: "scope-changed" };

export const IDLE_DOCUMENT_HISTORY_COPY: DocumentHistoryCopyState = {
  status: "idle",
};

function encodeCopyState(state: DocumentHistoryCopyState): {
  currentIndex: number | undefined;
  currentRun: number;
  currentVersionTime: string | undefined;
  status: DocHistoryCopyStatus;
} {
  switch (state.status) {
    case "idle":
      return {
        currentIndex: undefined,
        currentRun: 0,
        currentVersionTime: undefined,
        status: DocHistoryCopyStatus.IDLE,
      };
    case "confirming":
      return {
        currentIndex: state.index,
        currentRun: 0,
        currentVersionTime: state.versionTime ?? undefined,
        status: DocHistoryCopyStatus.CONFIRMING,
      };
    case "saving":
      return {
        currentIndex: state.index ?? undefined,
        currentRun: state.run,
        currentVersionTime: undefined,
        status: DocHistoryCopyStatus.SAVING,
      };
    case "saved":
      return {
        currentIndex: state.index ?? undefined,
        currentRun: 0,
        currentVersionTime: undefined,
        status: DocHistoryCopyStatus.SAVED,
      };
    case "refused":
      return {
        currentIndex: state.index ?? undefined,
        currentRun: 0,
        currentVersionTime: undefined,
        status: DocHistoryCopyStatus.REFUSED,
      };
  }
}

function encodeCopyEvent(event: DocumentHistoryCopyEvent): {
  eventHasCopy: boolean;
  eventIndex: number | undefined;
  eventKind: DocHistoryCopyEventKind;
  eventRun: number;
  eventVersionTime: string | undefined;
} {
  const base = {
    eventHasCopy: false,
    eventIndex: undefined,
    eventRun: 0,
    eventVersionTime: undefined,
  };
  switch (event.type) {
    case "requested":
      return {
        ...base,
        eventIndex: event.index,
        eventKind: DocHistoryCopyEventKind.REQUESTED,
        eventVersionTime: event.versionTime ?? undefined,
      };
    case "cancelled":
      return { ...base, eventKind: DocHistoryCopyEventKind.CANCELLED };
    case "confirmed":
      return {
        ...base,
        eventKind: DocHistoryCopyEventKind.CONFIRMED,
        eventRun: event.run,
      };
    case "finished":
      return {
        ...base,
        eventHasCopy: event.copy !== null,
        eventKind: DocHistoryCopyEventKind.FINISHED,
        eventRun: event.run,
      };
    case "stop-shown":
      return {
        ...base,
        eventIndex: event.index ?? undefined,
        eventKind: DocHistoryCopyEventKind.STOP_SHOWN,
      };
    case "withdrawn":
      return { ...base, eventKind: DocHistoryCopyEventKind.WITHDRAWN };
    case "scope-changed":
      return { ...base, eventKind: DocHistoryCopyEventKind.SCOPE_CHANGED };
  }
}

function resolveSavedCopy(
  state: DocumentHistoryCopyState,
  event: DocumentHistoryCopyEvent,
  useEventCopy: boolean,
): DocumentSummary {
  if (useEventCopy && event.type === "finished" && event.copy !== null) {
    return event.copy;
  }
  if (state.status === "saved") {
    return state.copy;
  }
  throw new Error("Document history copy saved transition missing summary");
}

/**
 * Pure transition backed by `tearleads-viewmodels`; returns the same reference
 * for ignored events. Only the current run may finish a copy, and a copy in
 * flight cannot be cancelled or replaced: its document may already exist.
 */
export function transitionDocumentHistoryCopy(
  state: DocumentHistoryCopyState,
  event: DocumentHistoryCopyEvent,
): DocumentHistoryCopyState {
  const response = getRustSliceViewModelClient().transitionDocumentHistoryCopy({
    ...encodeCopyState(state),
    ...encodeCopyEvent(event),
  });
  if (!response.changed) {
    return state;
  }
  switch (response.status) {
    case DocHistoryCopyStatus.IDLE:
      return IDLE_DOCUMENT_HISTORY_COPY;
    case DocHistoryCopyStatus.CONFIRMING:
      return {
        index: response.index ?? 0,
        status: "confirming",
        versionTime: response.versionTime ?? null,
      };
    case DocHistoryCopyStatus.SAVING:
      return {
        index: response.index ?? null,
        run: response.run,
        status: "saving",
      };
    case DocHistoryCopyStatus.SAVED:
      return {
        copy: resolveSavedCopy(state, event, response.useEventCopy),
        index: response.index ?? null,
        status: "saved",
      };
    case DocHistoryCopyStatus.REFUSED:
      return { index: response.index ?? null, status: "refused" };
    default:
      throw new Error(
        `Unexpected document history copy status: ${response.status}`,
      );
  }
}
