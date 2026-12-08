import { getRustSliceViewModelClient } from "@tearleads/app-domain/utils/rustViewModels";
import { DocSummaryDirEventKind, DocSummaryDirStatus } from "@tearleads/core";

/**
 * Phase of one document-summary directory subscription's load loop.
 *
 * - `idle`: no query in flight.
 * - `loading`: one query in flight, and nothing has asked for another.
 * - `loading-with-reload`: one query in flight, and a discovery or a live
 *   write arrived since it started, so the loop runs the query again.
 * - `disposed`: unsubscribed; every event is ignored.
 *
 * Replaces the `active` + `loading` + `reloadRequested` flags, whose
 * combinations without a query in flight (a reload queued while idle, a
 * loading loop after disposal) meant nothing.
 */
export type DocumentSummaryDirectoryState =
  | { readonly status: "idle" }
  | { readonly status: "loading" }
  | { readonly status: "loading-with-reload" }
  | { readonly status: "disposed" };

export type DocumentSummaryDirectoryEvent =
  /** `load()` was called: start the loop, or queue one more pass. */
  | { readonly type: "load-requested" }
  /** A live write landed; an in-flight query must run again. */
  | { readonly type: "persisted" }
  /** The loop begins a pass, consuming any queued reload. */
  | { readonly type: "pass-started" }
  /** The loop exited (no reload queued, or the subscription is stale). */
  | { readonly type: "loop-finished" }
  | { readonly type: "disposed" };

export const DIRECTORY_IDLE: DocumentSummaryDirectoryState = { status: "idle" };
const LOADING: DocumentSummaryDirectoryState = { status: "loading" };
const LOADING_WITH_RELOAD: DocumentSummaryDirectoryState = {
  status: "loading-with-reload",
};
const DISPOSED: DocumentSummaryDirectoryState = { status: "disposed" };

function encodeDirStatus(
  state: DocumentSummaryDirectoryState,
): DocSummaryDirStatus {
  switch (state.status) {
    case "idle":
      return DocSummaryDirStatus.IDLE;
    case "loading":
      return DocSummaryDirStatus.LOADING;
    case "loading-with-reload":
      return DocSummaryDirStatus.LOADING_WITH_RELOAD;
    case "disposed":
      return DocSummaryDirStatus.DISPOSED;
  }
}

function encodeDirEvent(
  event: DocumentSummaryDirectoryEvent,
): DocSummaryDirEventKind {
  switch (event.type) {
    case "load-requested":
      return DocSummaryDirEventKind.LOAD_REQUESTED;
    case "persisted":
      return DocSummaryDirEventKind.PERSISTED;
    case "pass-started":
      return DocSummaryDirEventKind.PASS_STARTED;
    case "loop-finished":
      return DocSummaryDirEventKind.LOOP_FINISHED;
    case "disposed":
      return DocSummaryDirEventKind.DISPOSED;
  }
}

function decodeDirStatus(
  status: DocSummaryDirStatus,
): DocumentSummaryDirectoryState {
  switch (status) {
    case DocSummaryDirStatus.IDLE:
      return DIRECTORY_IDLE;
    case DocSummaryDirStatus.LOADING:
      return LOADING;
    case DocSummaryDirStatus.LOADING_WITH_RELOAD:
      return LOADING_WITH_RELOAD;
    case DocSummaryDirStatus.DISPOSED:
      return DISPOSED;
    default:
      throw new Error(
        `Unexpected document summary directory status: ${status}`,
      );
  }
}

/**
 * Pure transition backed by `tearleads-viewmodels`; returns the same reference
 * for events that change nothing.
 *
 * | state \ event       | load-requested      | persisted           | pass-started | loop-finished | disposed |
 * | ------------------- | ------------------- | ------------------- | ------------ | ------------- | -------- |
 * | idle                | loading             | (same)              | (same)       | (same)        | disposed |
 * | loading             | loading-with-reload | loading-with-reload | (same)       | idle          | disposed |
 * | loading-with-reload | (same)              | (same)              | loading      | idle          | disposed |
 * | disposed            | (same)              | (same)              | (same)       | (same)        | (same)   |
 */
export function transitionDocumentSummaryDirectory(
  state: DocumentSummaryDirectoryState,
  event: DocumentSummaryDirectoryEvent,
): DocumentSummaryDirectoryState {
  const response =
    getRustSliceViewModelClient().transitionDocumentSummaryDirectory({
      eventKind: encodeDirEvent(event),
      status: encodeDirStatus(state),
    });
  if (!response.changed) {
    return state;
  }
  return decodeDirStatus(response.status);
}
