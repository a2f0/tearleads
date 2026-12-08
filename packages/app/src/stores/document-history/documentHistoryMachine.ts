import { getRustSliceViewModelClient } from "@tearleads/app-domain/utils/rustViewModels";
import type {
  DocumentHistory,
  DocumentHistoryChange,
  DocumentHistoryView,
} from "@tearleads/client-sdk";
import {
  DocHistoryEventKind,
  DocHistorySource,
  DocHistoryStatus,
} from "@tearleads/core";

/** One replayed stop: the document as it was, and what that stop changed. */
export interface ShownDocumentHistoryStop {
  readonly change: DocumentHistoryChange;
  readonly index: number;
  readonly view: DocumentHistoryView;
}

/**
 * Which history a ready replay has on screen: this device's capture, or the
 * replay of the signed uploads shown in its place. The capture stays open
 * under a signed replay, as `local`, for the way back.
 */
type ShownDocumentHistorySource =
  | { readonly source: "local" }
  | { readonly local: DocumentHistory; readonly source: "signed" };

/**
 * A document's history replay, tagged with the open that started it.
 *
 * - `loading`: reading the document's durable history.
 * - `unavailable`: the document has no durable history to replay yet.
 * - `failed`: the history could not be read, or a stop could not be replayed.
 * - `ready`: `history` is on screen, from `source`. `selectedIndex` is the
 *   stop the user asked for; `shown` is the stop on screen, which lags it
 *   while a replay runs. `newerAvailable` means edits became durable after
 *   this device's capture was taken.
 */
export type DocumentHistoryState =
  | { readonly run: number; readonly status: "loading" }
  | { readonly run: number; readonly status: "unavailable" }
  | {
      readonly message: string;
      readonly run: number;
      readonly status: "failed";
    }
  | ({
      readonly history: DocumentHistory;
      readonly newerAvailable: boolean;
      readonly playing: boolean;
      readonly run: number;
      readonly selectedIndex: number;
      readonly shown: ShownDocumentHistoryStop | null;
      readonly status: "ready";
    } & ShownDocumentHistorySource);

export type DocumentHistoryEvent =
  | { readonly run: number; readonly type: "open-started" }
  | {
      readonly history: DocumentHistory | null;
      readonly run: number;
      readonly type: "opened";
    }
  | {
      readonly message: string;
      readonly run: number;
      readonly type: "open-failed";
    }
  | { readonly index: number; readonly type: "seeked" }
  | { readonly delta: -1 | 1; readonly type: "stepped" }
  | { readonly type: "play-toggled" }
  | { readonly type: "tick" }
  | {
      /** The history the stop was replayed from. */
      readonly history: DocumentHistory;
      readonly stop: ShownDocumentHistoryStop;
      readonly type: "shown";
    }
  | {
      /** The history whose stop could not be replayed. */
      readonly history: DocumentHistory;
      readonly message: string;
      readonly type: "replay-failed";
    }
  | { readonly run: number; readonly type: "newer-found" }
  /** Show the replay of the signed uploads in place of the capture. */
  | { readonly signed: DocumentHistory; readonly type: "signed-shown" }
  /** Go back to this device's capture. */
  | { readonly type: "local-shown" };

type ReadyState = Extract<DocumentHistoryState, { status: "ready" }>;

export const INITIAL_DOCUMENT_HISTORY: DocumentHistoryState = {
  run: 0,
  status: "loading",
};

function lastIndex(state: ReadyState): number {
  return state.history.stops.length - 1;
}

/**
 * Whether a stop is the document as it is now, so there is nothing to
 * restore: the newest stop of a capture that no later edit has overtaken.
 * Once newer edits exist, the capture's last stop is a past version too. No
 * stop of a signed replay qualifies: this device's copy differs from it.
 */
export function isCurrentDocumentVersion(
  state: ReadyState,
  index: number,
): boolean {
  return (
    state.source === "local" &&
    index === lastIndex(state) &&
    !state.newerAvailable
  );
}

/**
 * This device's capture, whichever history is on screen; null while none is
 * open. A different one is a different capture.
 */
export function localDocumentHistory(
  state: DocumentHistoryState,
): DocumentHistory | null {
  if (state.status !== "ready") return null;
  return state.source === "signed" ? state.local : state.history;
}

function encodeHistoryState(state: DocumentHistoryState): {
  currentLocalStopsLen: number;
  currentMessage: string;
  currentNewerAvailable: boolean;
  currentPlaying: boolean;
  currentRun: number;
  currentSelectedIndex: number;
  currentShownIndex: number | undefined;
  currentSource: DocHistorySource;
  currentStopsLen: number;
  status: DocHistoryStatus;
} {
  const base = {
    currentLocalStopsLen: 0,
    currentMessage: "",
    currentNewerAvailable: false,
    currentPlaying: false,
    currentRun: state.run,
    currentSelectedIndex: 0,
    currentShownIndex: undefined,
    currentSource: DocHistorySource.UNSPECIFIED,
    currentStopsLen: 0,
  };
  switch (state.status) {
    case "loading":
      return { ...base, status: DocHistoryStatus.LOADING };
    case "unavailable":
      return { ...base, status: DocHistoryStatus.UNAVAILABLE };
    case "failed":
      return {
        ...base,
        currentMessage: state.message,
        status: DocHistoryStatus.FAILED,
      };
    case "ready":
      return {
        ...base,
        currentLocalStopsLen:
          state.source === "signed" ? state.local.stops.length : 0,
        currentNewerAvailable: state.newerAvailable,
        currentPlaying: state.playing,
        currentSelectedIndex: state.selectedIndex,
        currentShownIndex: state.shown?.index,
        currentSource:
          state.source === "signed"
            ? DocHistorySource.SIGNED
            : DocHistorySource.LOCAL,
        currentStopsLen: state.history.stops.length,
        status: DocHistoryStatus.READY,
      };
  }
}

function encodeHistoryEvent(
  state: DocumentHistoryState,
  event: DocumentHistoryEvent,
) {
  const base = {
    eventDelta: 0,
    eventHasHistory: false,
    eventIndex: 0,
    eventMessage: "",
    eventRun: 0,
    eventSameHistory: false,
    eventShownIndex: 0,
    eventStopsLen: 0,
  };
  switch (event.type) {
    case "open-started":
      return {
        ...base,
        eventKind: DocHistoryEventKind.OPEN_STARTED,
        eventRun: event.run,
      };
    case "opened":
      return {
        ...base,
        eventHasHistory: event.history !== null,
        eventKind: DocHistoryEventKind.OPENED,
        eventRun: event.run,
        eventStopsLen: event.history?.stops.length ?? 0,
      };
    case "open-failed":
      return {
        ...base,
        eventKind: DocHistoryEventKind.OPEN_FAILED,
        eventMessage: event.message,
        eventRun: event.run,
      };
    case "seeked":
      return {
        ...base,
        eventIndex: event.index,
        eventKind: DocHistoryEventKind.SEEKED,
      };
    case "stepped":
      return {
        ...base,
        eventDelta: event.delta,
        eventKind: DocHistoryEventKind.STEPPED,
      };
    case "play-toggled":
      return { ...base, eventKind: DocHistoryEventKind.PLAY_TOGGLED };
    case "tick":
      return { ...base, eventKind: DocHistoryEventKind.TICK };
    case "shown":
      return {
        ...base,
        eventKind: DocHistoryEventKind.SHOWN,
        eventSameHistory:
          state.status === "ready" && event.history === state.history,
        eventShownIndex: event.stop.index,
      };
    case "replay-failed":
      return {
        ...base,
        eventKind: DocHistoryEventKind.REPLAY_FAILED,
        eventMessage: event.message,
        eventSameHistory:
          state.status === "ready" && event.history === state.history,
      };
    case "newer-found":
      return {
        ...base,
        eventKind: DocHistoryEventKind.NEWER_FOUND,
        eventRun: event.run,
      };
    case "signed-shown":
      return {
        ...base,
        eventKind: DocHistoryEventKind.SIGNED_SHOWN,
        eventStopsLen: event.signed.stops.length,
      };
    case "local-shown":
      return { ...base, eventKind: DocHistoryEventKind.LOCAL_SHOWN };
  }
}

function resolveShownStop(
  state: DocumentHistoryState,
  event: DocumentHistoryEvent,
  clearShown: boolean,
  useEventShown: boolean,
): ShownDocumentHistoryStop | null {
  if (clearShown) return null;
  if (useEventShown && event.type === "shown") return event.stop;
  return state.status === "ready" ? state.shown : null;
}

function resolveReadyHistory(
  state: DocumentHistoryState,
  event: DocumentHistoryEvent,
  useEventHistory: boolean,
  restoreLocalToHistory: boolean,
): DocumentHistory {
  if (useEventHistory) {
    if (event.type === "opened" && event.history !== null) return event.history;
    if (event.type === "signed-shown") return event.signed;
  }
  if (
    restoreLocalToHistory &&
    state.status === "ready" &&
    state.source === "signed"
  ) {
    return state.local;
  }
  if (state.status === "ready") {
    return state.history;
  }
  throw new Error("Document history ready transition missing history handle");
}

function resolveLocalHandle(
  state: DocumentHistoryState,
  moveHistoryToLocal: boolean,
): DocumentHistory {
  if (moveHistoryToLocal && state.status === "ready") {
    return state.history;
  }
  if (state.status === "ready" && state.source === "signed") {
    return state.local;
  }
  throw new Error("Signed document history transition missing local capture");
}

/**
 * Pure transition backed by `tearleads-viewmodels`; returns the same reference
 * for ignored events so React skips the re-render. Only the current run may
 * finish an open or report newer edits, and a stop is shown, or fails the
 * replay, only when it was replayed from the history on screen.
 */
export function transitionDocumentHistory(
  state: DocumentHistoryState,
  event: DocumentHistoryEvent,
): DocumentHistoryState {
  const response = getRustSliceViewModelClient().transitionDocumentHistory({
    ...encodeHistoryState(state),
    ...encodeHistoryEvent(state, event),
  });
  if (!response.changed) {
    return state;
  }
  switch (response.status) {
    case DocHistoryStatus.LOADING:
      return { run: response.run, status: "loading" };
    case DocHistoryStatus.UNAVAILABLE:
      return { run: response.run, status: "unavailable" };
    case DocHistoryStatus.FAILED:
      return {
        message: response.message,
        run: response.run,
        status: "failed",
      };
    case DocHistoryStatus.READY: {
      const common = {
        history: resolveReadyHistory(
          state,
          event,
          response.useEventHistory,
          response.restoreLocalToHistory,
        ),
        newerAvailable: response.newerAvailable,
        playing: response.playing,
        run: response.run,
        selectedIndex: response.selectedIndex,
        shown: resolveShownStop(
          state,
          event,
          response.clearShown,
          response.useEventShown,
        ),
        status: "ready" as const,
      };
      if (response.source === DocHistorySource.SIGNED) {
        return {
          ...common,
          local: resolveLocalHandle(state, response.moveHistoryToLocal),
          source: "signed",
        };
      }
      return { ...common, source: "local" };
    }
    default:
      throw new Error(`Unexpected document history status: ${response.status}`);
  }
}
