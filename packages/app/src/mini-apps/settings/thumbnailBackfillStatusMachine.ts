import type { Thumbnails } from "@tearleads/client-sdk";

type ThumbnailBackfillPhase = Thumbnails["backfill"];

export interface ThumbnailBackfillStatusDelays {
  /** A pass shorter than this never shows, so quick sync checks do not blink. */
  readonly enterMs: number;
  /** Passes that follow within this gap stay steady instead of blinking off. */
  readonly exitMs: number;
}

export const DEFAULT_THUMBNAIL_BACKFILL_STATUS_DELAYS: ThumbnailBackfillStatusDelays =
  {
    enterMs: 300,
    exitMs: 1_000,
  };

/**
 * Visibility state for thumbnail backfill progress under "Clear thumbnail cache".
 *
 * - `hidden`: no backfill message shown.
 * - `entering`: backfill started; waits `enterMs` before showing so rapid no-op
 *   or instant sync scans never flicker into view.
 * - `visible`: backfill message shown, keeping progress text steady across
 *   chained passes instead of flashing "Checking..." between batches.
 * - `leaving`: backfill went idle; holds the last message for `exitMs` so
 *   back-to-back synced attachments read as one stretch without extending on
 *   no-op checks.
 *
 * Effects run on entering `entering` or `leaving` (arming their delay timer)
 * and clean up on leaving either status.
 */
export type ThumbnailBackfillStatusState =
  | { readonly status: "hidden" }
  | {
      readonly hasProgress: boolean;
      readonly message: string;
      readonly status: "entering";
    }
  | {
      readonly hasProgress: boolean;
      readonly message: string;
      readonly status: "visible";
    }
  | {
      readonly message: string;
      readonly status: "leaving";
    };

export type ThumbnailBackfillStatusEvent =
  | { readonly phase: ThumbnailBackfillPhase; readonly type: "phase-changed" }
  | { readonly type: "delay-elapsed" }
  | { readonly type: "reset" };

export const HIDDEN_THUMBNAIL_BACKFILL_STATUS: ThumbnailBackfillStatusState = {
  status: "hidden",
};

function formatBackfillMessage(
  phase: Extract<ThumbnailBackfillPhase, { readonly status: "running" }>,
): string {
  if (phase.total === 0) return "Checking for attachments without thumbnails…";
  // A source added during the pass can carry `done` past the first count.
  const done = Math.min(phase.done, phase.total);
  return `Generating thumbnails: ${done} of ${phase.total}`;
}

/** The backfill message currently shown to the user, or null when hidden. */
export function shownThumbnailBackfillMessage(
  state: ThumbnailBackfillStatusState,
): string | null {
  return state.status === "visible" || state.status === "leaving"
    ? state.message
    : null;
}

function transitionRunning(
  state: ThumbnailBackfillStatusState,
  phase: Extract<ThumbnailBackfillPhase, { readonly status: "running" }>,
): ThumbnailBackfillStatusState {
  const hasProgress = phase.total > 0;
  const message = formatBackfillMessage(phase);
  switch (state.status) {
    case "hidden":
      return { hasProgress, message, status: "entering" };
    case "entering":
      if (state.hasProgress && !hasProgress) return state;
      if (state.hasProgress === hasProgress && state.message === message) {
        return state;
      }
      return { hasProgress, message, status: "entering" };
    case "visible":
      if (state.hasProgress && !hasProgress) return state;
      if (state.hasProgress === hasProgress && state.message === message) {
        return state;
      }
      return { hasProgress, message, status: "visible" };
    case "leaving":
      return hasProgress
        ? { hasProgress: true, message, status: "visible" }
        : state;
  }
}

function transitionDelayElapsed(
  state: ThumbnailBackfillStatusState,
): ThumbnailBackfillStatusState {
  switch (state.status) {
    case "entering":
      return {
        hasProgress: state.hasProgress,
        message: state.message,
        status: "visible",
      };
    case "leaving":
      return HIDDEN_THUMBNAIL_BACKFILL_STATUS;
    default:
      return state;
  }
}

function transitionPhaseChanged(
  state: ThumbnailBackfillStatusState,
  phase: ThumbnailBackfillPhase,
): ThumbnailBackfillStatusState {
  switch (phase.status) {
    case "off":
    case "waiting":
      return state.status === "hidden"
        ? state
        : HIDDEN_THUMBNAIL_BACKFILL_STATUS;
    case "idle":
      if (state.status === "entering") return HIDDEN_THUMBNAIL_BACKFILL_STATUS;
      if (state.status === "visible") {
        return { message: state.message, status: "leaving" };
      }
      return state;
    case "running":
      return transitionRunning(state, phase);
  }
}

/** Pure transition; returns the same reference for ignored events. */
export function transitionThumbnailBackfillStatus(
  state: ThumbnailBackfillStatusState,
  event: ThumbnailBackfillStatusEvent,
): ThumbnailBackfillStatusState {
  switch (event.type) {
    case "reset":
      return state.status === "hidden"
        ? state
        : HIDDEN_THUMBNAIL_BACKFILL_STATUS;
    case "delay-elapsed":
      return transitionDelayElapsed(state);
    case "phase-changed":
      return transitionPhaseChanged(state, event.phase);
  }
}
