import { getRustSliceViewModelClient } from "@tearleads/app-domain/utils/rustViewModels";
import {
  QueueReadLoopEventKind,
  QueueReadLoopRerun,
  QueueReadLoopStatus,
} from "@tearleads/core";

/**
 * When a queue-read store reads its SDK queue: one read at a time, with
 * requests that arrive mid-read coalesced into one follow-up.
 *
 * - `idle`: nothing scheduled.
 * - `waiting`: a read starts when the coalescing delay ends.
 * - `reading`: a read is in flight; `rerun` says whether one follows it at
 *   once (`now`, for an opened view or Refresh), after the delay (`soon`, for
 *   a change signal), or not at all.
 *
 * Every state counts the reads started so far. Effects run on entering a
 * state: `waiting` arms the delay, and a higher count in `reading` starts that
 * read, even straight after the previous one. Leaving `waiting` disarms the
 * delay.
 */
export type QueueReadLoopState =
  | { readonly reads: number; readonly status: "idle" }
  | { readonly reads: number; readonly status: "waiting" }
  | {
      readonly reads: number;
      readonly rerun: "none" | "soon" | "now";
      readonly status: "reading";
    };

export type QueueReadLoopEvent =
  /** A change signal (`immediate: false`) or an opened view or Refresh. */
  | { readonly immediate: boolean; readonly type: "requested" }
  | { readonly type: "delay-elapsed" }
  | { readonly type: "read-settled"; readonly watched: boolean }
  /** The last view stopped watching, so pending follow-ups are dropped. */
  | { readonly type: "unwatched" };

export const IDLE_QUEUE_READ_LOOP: QueueReadLoopState = {
  reads: 0,
  status: "idle",
};

function encodeLoopRerun(rerun: "none" | "soon" | "now"): QueueReadLoopRerun {
  switch (rerun) {
    case "none":
      return QueueReadLoopRerun.NONE;
    case "soon":
      return QueueReadLoopRerun.SOON;
    case "now":
      return QueueReadLoopRerun.NOW;
  }
}

function decodeLoopRerun(rerun: QueueReadLoopRerun): "none" | "soon" | "now" {
  switch (rerun) {
    case QueueReadLoopRerun.NONE:
      return "none";
    case QueueReadLoopRerun.SOON:
      return "soon";
    case QueueReadLoopRerun.NOW:
      return "now";
    default:
      throw new Error(`Unexpected queue read loop rerun: ${rerun}`);
  }
}

function encodeLoopState(state: QueueReadLoopState): {
  currentReads: number;
  currentRerun: QueueReadLoopRerun;
  status: QueueReadLoopStatus;
} {
  switch (state.status) {
    case "idle":
      return {
        currentReads: state.reads,
        currentRerun: QueueReadLoopRerun.NONE,
        status: QueueReadLoopStatus.IDLE,
      };
    case "waiting":
      return {
        currentReads: state.reads,
        currentRerun: QueueReadLoopRerun.NONE,
        status: QueueReadLoopStatus.WAITING,
      };
    case "reading":
      return {
        currentReads: state.reads,
        currentRerun: encodeLoopRerun(state.rerun),
        status: QueueReadLoopStatus.READING,
      };
  }
}

function encodeLoopEvent(event: QueueReadLoopEvent): {
  eventImmediate: boolean;
  eventKind: QueueReadLoopEventKind;
  eventWatched: boolean;
} {
  switch (event.type) {
    case "requested":
      return {
        eventImmediate: event.immediate,
        eventKind: QueueReadLoopEventKind.REQUESTED,
        eventWatched: false,
      };
    case "delay-elapsed":
      return {
        eventImmediate: false,
        eventKind: QueueReadLoopEventKind.DELAY_ELAPSED,
        eventWatched: false,
      };
    case "read-settled":
      return {
        eventImmediate: false,
        eventKind: QueueReadLoopEventKind.READ_SETTLED,
        eventWatched: event.watched,
      };
    case "unwatched":
      return {
        eventImmediate: false,
        eventKind: QueueReadLoopEventKind.UNWATCHED,
        eventWatched: false,
      };
  }
}

/**
 * Pure transition backed by `tearleads-viewmodels`; returns the same reference
 * for ignored events.
 *
 * | state \ event | requested (immediate) | requested (later) | delay-elapsed | read-settled (watched)       | unwatched  |
 * | ------------- | --------------------- | ----------------- | ------------- | ---------------------------- | ---------- |
 * | idle          | next read             | waiting           | (same)        | (same)                       | (same)     |
 * | waiting       | next read             | (same)            | next read     | (same)                       | idle       |
 * | reading       | rerun now             | rerun soon        | (same)        | next read, waiting, or idle  | rerun none |
 */
export function transitionQueueReadLoop(
  state: QueueReadLoopState,
  event: QueueReadLoopEvent,
): QueueReadLoopState {
  const response = getRustSliceViewModelClient().transitionQueueReadLoop({
    ...encodeLoopState(state),
    ...encodeLoopEvent(event),
  });
  if (!response.changed) {
    return state;
  }
  switch (response.status) {
    case QueueReadLoopStatus.IDLE:
      return { reads: response.reads, status: "idle" };
    case QueueReadLoopStatus.WAITING:
      return { reads: response.reads, status: "waiting" };
    case QueueReadLoopStatus.READING:
      return {
        reads: response.reads,
        rerun: decodeLoopRerun(response.rerun),
        status: "reading",
      };
    default:
      throw new Error(`Unexpected queue read loop status: ${response.status}`);
  }
}
