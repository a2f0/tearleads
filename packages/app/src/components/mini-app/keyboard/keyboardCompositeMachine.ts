import type { PendingFocusTarget } from "./keyboardNavigation";

export type KeyboardCompositeFocusState =
  | {
      readonly chosenKey: string | null;
      readonly defaultActiveKey: string | null;
      readonly resetKey: unknown;
      readonly status: "idle";
    }
  | {
      readonly chosenKey: string | null;
      readonly defaultActiveKey: string | null;
      readonly pending: PendingFocusTarget;
      readonly resetKey: unknown;
      readonly status: "pending";
    };

export type KeyboardCompositeFocusEvent =
  | { readonly type: "cancel-pending" }
  | { readonly key: string; readonly type: "focus-item" }
  | {
      readonly chosenKey: string | null;
      readonly pending: PendingFocusTarget;
      readonly type: "request-pending";
    }
  | {
      readonly defaultActiveKey: string | null;
      readonly resetKey: unknown;
      readonly type: "sync-context";
    };

export function createIdleCompositeFocusState(
  resetKey: unknown,
  defaultActiveKey: string | null,
): KeyboardCompositeFocusState {
  return {
    chosenKey: null,
    defaultActiveKey,
    resetKey,
    status: "idle",
  };
}

/**
 * Pure state machine for roving-tabindex composites (1D lists and 2D grids).
 * Keeps the user's chosen item key, pending virtualized focus jump, and reset
 * context in one closed discriminated union (`idle` | `pending`).
 */
export function transitionKeyboardCompositeFocus(
  state: KeyboardCompositeFocusState,
  event: KeyboardCompositeFocusEvent,
): KeyboardCompositeFocusState {
  switch (event.type) {
    case "sync-context":
      if (
        Object.is(state.resetKey, event.resetKey) &&
        state.defaultActiveKey === event.defaultActiveKey
      ) {
        return state;
      }
      return createIdleCompositeFocusState(
        event.resetKey,
        event.defaultActiveKey,
      );

    case "cancel-pending":
      return state.status === "pending"
        ? {
            chosenKey: state.chosenKey,
            defaultActiveKey: state.defaultActiveKey,
            resetKey: state.resetKey,
            status: "idle",
          }
        : state;

    case "focus-item":
      return {
        chosenKey: event.key,
        defaultActiveKey: state.defaultActiveKey,
        resetKey: state.resetKey,
        status: "idle",
      };

    case "request-pending":
      return {
        chosenKey: event.chosenKey ?? state.chosenKey,
        defaultActiveKey: state.defaultActiveKey,
        pending: event.pending,
        resetKey: state.resetKey,
        status: "pending",
      };
  }
}
