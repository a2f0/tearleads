/**
 * Closed state machine for one host process / worker lifetime's Loro clean-exit
 * and hidden-exit marker lifecycle (`VoidUpdateProgress.tla`, `#3194`).
 */

export type LoroHostLifetimeState =
  | {
      readonly status: "isolateOnly";
    }
  | {
      readonly status: "active";
      readonly lifetimeId: string;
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
  | { readonly type: "VISIBILITY_CHANGED"; readonly hidden: boolean }
  | { readonly type: "CLEAN_EXIT" }
  | { readonly type: "CRASHED" };

export type LoroHostLifetimeEffect =
  | { readonly type: "SET_HIDDEN_MARKER"; readonly lifetimeId: string }
  | { readonly type: "CLEAR_HIDDEN_MARKER"; readonly lifetimeId: string }
  | { readonly type: "DETACH_LISTENERS" };

export interface LoroHostLifetimeTransition {
  readonly state: LoroHostLifetimeState;
  readonly effects: ReadonlyArray<LoroHostLifetimeEffect>;
}

/**
 * Pure transition for {@link LoroHostLifetimeState}.
 *
 * - In `isolateOnly`, no markers are ever written.
 * - In `active`, visibility transitions keep the synchronous hidden marker in
 *   step with the page/webview visibility (`HiddenKill`).
 * - `CLEAN_EXIT` detaches listeners and latches the hidden marker so even an
 *   interrupted teardown is never charged as a visible crash.
 * - `CRASHED` detaches listeners WITHOUT writing a hidden marker (preserving
 *   any hidden marker already written if the host was hidden at crash time, and
 *   preserving its absence if the host crashed while visible, even if a
 *   subsequent crash-recovery reload fires `pagehide`).
 */
export function transitionLoroHostLifetime(
  state: LoroHostLifetimeState,
  event: LoroHostLifetimeEvent,
): LoroHostLifetimeTransition {
  if (state.status !== "active") {
    return { effects: [], state };
  }
  switch (event.type) {
    case "VISIBILITY_CHANGED": {
      if (state.hidden === event.hidden) {
        return { effects: [], state };
      }
      return {
        effects: [
          event.hidden
            ? { lifetimeId: state.lifetimeId, type: "SET_HIDDEN_MARKER" }
            : { lifetimeId: state.lifetimeId, type: "CLEAR_HIDDEN_MARKER" },
        ],
        state: {
          hidden: event.hidden,
          lifetimeId: state.lifetimeId,
          status: "active",
        },
      };
    }
    case "CLEAN_EXIT":
      return {
        effects: [
          { type: "DETACH_LISTENERS" },
          { lifetimeId: state.lifetimeId, type: "SET_HIDDEN_MARKER" },
        ],
        state: {
          lifetimeId: state.lifetimeId,
          status: "cleanExit",
        },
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
  }
}
