import { getRustSliceViewModelClient } from "@tearleads/app-domain/utils/rustViewModels";
import type { DocumentSummary } from "@tearleads/client-sdk";
import { DocSummaryLoadEventKind, DocSummaryLoadStatus } from "@tearleads/core";

/**
 * The summary of a document a route names by local id, tagged with the load
 * that asked for it.
 *
 * - `loading`: the loader has been asked and has not answered.
 * - `loaded`: the summary is known, from the caller or the loader.
 * - `missing`: the loader answered with none. The document is not hydrated on
 *   this device yet, or the route was refused it; a later load may differ.
 * - `failed`: the loader threw.
 */
export type DocumentSummaryLoadState =
  | { readonly request: number; readonly status: "loading" }
  | { readonly documentSummary: DocumentSummary; readonly status: "loaded" }
  | { readonly request: number; readonly status: "missing" }
  | {
      readonly message: string;
      readonly request: number;
      readonly status: "failed";
    };

export type DocumentSummaryLoadEvent =
  /** The caller already holds the document's summary. */
  | { readonly documentSummary: DocumentSummary; readonly type: "known" }
  | { readonly request: number; readonly type: "load-started" }
  | {
      readonly documentSummary: DocumentSummary | null;
      readonly request: number;
      readonly type: "load-finished";
    }
  | {
      readonly message: string;
      readonly request: number;
      readonly type: "load-failed";
    };

export function initialDocumentSummaryLoad(
  known: DocumentSummary | null,
): DocumentSummaryLoadState {
  return known === null
    ? { request: 0, status: "loading" }
    : { documentSummary: known, status: "loaded" };
}

function encodeSummaryLoadState(state: DocumentSummaryLoadState): {
  currentMessage: string;
  currentRequest: number;
  status: DocSummaryLoadStatus;
} {
  switch (state.status) {
    case "loading":
      return {
        currentMessage: "",
        currentRequest: state.request,
        status: DocSummaryLoadStatus.LOADING,
      };
    case "loaded":
      return {
        currentMessage: "",
        currentRequest: 0,
        status: DocSummaryLoadStatus.LOADED,
      };
    case "missing":
      return {
        currentMessage: "",
        currentRequest: state.request,
        status: DocSummaryLoadStatus.MISSING,
      };
    case "failed":
      return {
        currentMessage: state.message,
        currentRequest: state.request,
        status: DocSummaryLoadStatus.FAILED,
      };
  }
}

function encodeSummaryLoadEvent(
  state: DocumentSummaryLoadState,
  event: DocumentSummaryLoadEvent,
): {
  eventHasSummary: boolean;
  eventKind: DocSummaryLoadEventKind;
  eventMessage: string;
  eventRequest: number;
  eventSameSummary: boolean;
} {
  switch (event.type) {
    case "known":
      return {
        eventHasSummary: true,
        eventKind: DocSummaryLoadEventKind.KNOWN,
        eventMessage: "",
        eventRequest: 0,
        eventSameSummary:
          state.status === "loaded" &&
          state.documentSummary === event.documentSummary,
      };
    case "load-started":
      return {
        eventHasSummary: false,
        eventKind: DocSummaryLoadEventKind.LOAD_STARTED,
        eventMessage: "",
        eventRequest: event.request,
        eventSameSummary: false,
      };
    case "load-finished":
      return {
        eventHasSummary: event.documentSummary !== null,
        eventKind: DocSummaryLoadEventKind.LOAD_FINISHED,
        eventMessage: "",
        eventRequest: event.request,
        eventSameSummary: false,
      };
    case "load-failed":
      return {
        eventHasSummary: false,
        eventKind: DocSummaryLoadEventKind.LOAD_FAILED,
        eventMessage: event.message,
        eventRequest: event.request,
        eventSameSummary: false,
      };
  }
}

function resolveEventSummary(event: DocumentSummaryLoadEvent): DocumentSummary {
  if (event.type === "known") {
    return event.documentSummary;
  }
  if (event.type === "load-finished" && event.documentSummary !== null) {
    return event.documentSummary;
  }
  throw new Error("Document summary load transitioned to loaded without data");
}

/**
 * Pure transition backed by `tearleads-viewmodels`; returns the same reference
 * for ignored events. Only the newest load may finish or fail. A load that
 * starts while the summary is `missing` stays `missing` until it answers, so
 * retrying does not flash a loading state.
 *
 * | state \ event | known  | load-started        | load-finished (request) | load-failed (request) |
 * | ------------- | ------ | ------------------- | ----------------------- | --------------------- |
 * | loading       | loaded | loading             | loaded or missing       | failed                |
 * | loaded        | loaded | loading             | (same)                  | (same)                |
 * | missing       | loaded | missing, new request| loaded or missing       | failed                |
 * | failed        | loaded | loading             | (same)                  | (same)                |
 */
export function transitionDocumentSummaryLoad(
  state: DocumentSummaryLoadState,
  event: DocumentSummaryLoadEvent,
): DocumentSummaryLoadState {
  const response = getRustSliceViewModelClient().transitionDocumentSummaryLoad({
    ...encodeSummaryLoadState(state),
    ...encodeSummaryLoadEvent(state, event),
  });
  if (!response.changed) {
    return state;
  }
  switch (response.status) {
    case DocSummaryLoadStatus.LOADING:
      return { request: response.request, status: "loading" };
    case DocSummaryLoadStatus.LOADED:
      return {
        documentSummary: resolveEventSummary(event),
        status: "loaded",
      };
    case DocSummaryLoadStatus.MISSING:
      return { request: response.request, status: "missing" };
    case DocSummaryLoadStatus.FAILED:
      return {
        message: response.message,
        request: response.request,
        status: "failed",
      };
    default:
      throw new Error(
        `Unexpected document summary load status: ${response.status}`,
      );
  }
}
