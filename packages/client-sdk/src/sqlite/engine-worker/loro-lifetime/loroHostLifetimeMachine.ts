/**
 * Closed state machine for one host process / worker lifetime's positive Loro
 * visibility marker lifecycle (`VoidUpdateProgress.tla`, `#3194`).
 *
 * The host writes `tearleads-loro-visible:<scope>:<lifetimeId>` only after
 * `SYNC_PREPARED` and only while visible, removing it (`removeItem`, which
 * cannot fail with quota exhaustion) on hide, `pagehide`, or clean exit.
 * Absence of the marker always fails closed (never charges a hidden death).
 */

export type LoroHostLifetimeState =
  | {
      readonly status: "isolateOnly";
    }
  | {
      readonly status: "active";
      readonly lifetimeId: string;
      readonly synced: boolean;
      readonly hidden: boolean;
    }
  | {
      readonly status: "cleanExit";
      readonly lifetimeId: string;
    }
  | {
      readonly status: "crashed";
      readonly lifetimeId: string;
      readonly hiddenAtCrash: boolean;
    };

export type LoroHostLifetimeEvent =
  | { readonly type: "SYNC_PREPARED" }
  | { readonly type: "VISIBILITY_CHANGED"; readonly hidden: boolean }
  | { readonly type: "CLEAN_EXIT" }
  | { readonly type: "CRASHED" }
  | { readonly type: "STORAGE_WRITE_FAILED" };

export type LoroHostLifetimeEffect =
  | { readonly type: "SET_VISIBLE_MARKER"; readonly lifetimeId: string }
  | { readonly type: "CLEAR_VISIBLE_MARKER"; readonly lifetimeId: string }
  | { readonly type: "DETACH_LISTENERS" };

export interface LoroHostLifetimeTransition {
  readonly state: LoroHostLifetimeState;
  readonly effects: ReadonlyArray<LoroHostLifetimeEffect>;
}

/**
 * Pure transition for {@link LoroHostLifetimeState}.
 *
 * - Before `SYNC_PREPARED`, visibility changes are tracked in memory without
 *   touching `localStorage`, so sessions that never sync write zero keys.
 * - On `SYNC_PREPARED`, if visible, emits `SET_VISIBLE_MARKER` synchronously;
 *   if storage rejects that write (`STORAGE_WRITE_FAILED`), falls back to
 *   `isolateOnly` and detaches listeners.
 * - While synced and `active`, hiding emits `CLEAR_VISIBLE_MARKER` and
 *   returning to visible emits `SET_VISIBLE_MARKER` (whose failure leaves the
 *   marker absent and therefore fails closed).
 * - `CLEAN_EXIT` detaches listeners and emits `CLEAR_VISIBLE_MARKER` (if synced).
 * - `CRASHED` detaches listeners WITHOUT clearing the visible marker so a
 *   subsequent crash-recovery reload (`pagehide`) or `close()` never erases a
 *   confirmed visible crash.
 */
export function transitionLoroHostLifetime(
  state: LoroHostLifetimeState,
  event: LoroHostLifetimeEvent,
): LoroHostLifetimeTransition {
  if (state.status !== "active") {
    return { effects: [], state };
  }
  switch (event.type) {
    case "SYNC_PREPARED": {
      const nextState: LoroHostLifetimeState = { ...state, synced: true };
      return {
        effects: state.hidden
          ? []
          : [{ lifetimeId: state.lifetimeId, type: "SET_VISIBLE_MARKER" }],
        state: nextState,
      };
    }
    case "VISIBILITY_CHANGED": {
      if (state.hidden === event.hidden) {
        return { effects: [], state };
      }
      const nextState: LoroHostLifetimeState = {
        ...state,
        hidden: event.hidden,
      };
      if (!state.synced) {
        return { effects: [], state: nextState };
      }
      return {
        effects: [
          event.hidden
            ? { lifetimeId: state.lifetimeId, type: "CLEAR_VISIBLE_MARKER" }
            : { lifetimeId: state.lifetimeId, type: "SET_VISIBLE_MARKER" },
        ],
        state: nextState,
      };
    }
    case "CLEAN_EXIT":
      return {
        effects: state.synced
          ? [
              { type: "DETACH_LISTENERS" },
              { lifetimeId: state.lifetimeId, type: "CLEAR_VISIBLE_MARKER" },
            ]
          : [{ type: "DETACH_LISTENERS" }],
        state: { lifetimeId: state.lifetimeId, status: "cleanExit" },
      };
    case "CRASHED":
      return {
        effects: [{ type: "DETACH_LISTENERS" }],
        state: {
          hiddenAtCrash: state.hidden,
          lifetimeId: state.lifetimeId,
          status: "crashed",
        },
      };
    case "STORAGE_WRITE_FAILED":
      return {
        effects: [
          { type: "DETACH_LISTENERS" },
          { lifetimeId: state.lifetimeId, type: "CLEAR_VISIBLE_MARKER" },
        ],
        state: { status: "isolateOnly" },
      };
  }
}
