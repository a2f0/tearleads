// A picker selection: a stored icon id, or null for the subject's default.
export type IconSelection = string | null;

export type BundledIconPickerState =
  | { readonly status: "idle" }
  | {
      readonly baseSelectedIcon: IconSelection;
      readonly pendingIcon: IconSelection;
      readonly requestId: number;
      readonly status: "saving";
    }
  | {
      readonly baseSelectedIcon: IconSelection;
      readonly settledIcon: IconSelection;
      readonly status: "settled";
    }
  | {
      readonly message: string;
      readonly status: "error";
    };

export type BundledIconPickerEvent =
  | {
      readonly baseSelectedIcon: IconSelection;
      readonly icon: IconSelection;
      readonly requestId: number;
      readonly type: "start";
    }
  | {
      readonly currentSelectedIcon: IconSelection;
      readonly requestId: number;
      readonly type: "succeed";
    }
  | {
      readonly message: string;
      readonly requestId: number;
      readonly type: "fail";
    }
  | { readonly selectedIcon: IconSelection; readonly type: "sync-prop" }
  | { readonly type: "reset" };

export const INITIAL_BUNDLED_ICON_PICKER_STATE: BundledIconPickerState = {
  status: "idle",
};

export function transitionBundledIconPicker(
  state: BundledIconPickerState,
  event: BundledIconPickerEvent,
): BundledIconPickerState {
  switch (event.type) {
    case "reset":
      return INITIAL_BUNDLED_ICON_PICKER_STATE;
    case "start":
      return {
        baseSelectedIcon: event.baseSelectedIcon,
        pendingIcon: event.icon,
        requestId: event.requestId,
        status: "saving",
      };
    case "succeed":
      if (state.status !== "saving" || state.requestId !== event.requestId) {
        return state;
      }
      if (
        event.currentSelectedIcon === state.pendingIcon ||
        event.currentSelectedIcon !== state.baseSelectedIcon
      ) {
        return INITIAL_BUNDLED_ICON_PICKER_STATE;
      }
      return {
        baseSelectedIcon: state.baseSelectedIcon,
        settledIcon: state.pendingIcon,
        status: "settled",
      };
    case "fail":
      if (state.status !== "saving" || state.requestId !== event.requestId) {
        return state;
      }
      return {
        message: event.message,
        status: "error",
      };
    case "sync-prop":
      if (
        state.status === "settled" &&
        (state.settledIcon === event.selectedIcon ||
          event.selectedIcon !== state.baseSelectedIcon)
      ) {
        return INITIAL_BUNDLED_ICON_PICKER_STATE;
      }
      return state;
  }
}

export function getDisplayedBundledIcon(
  state: BundledIconPickerState,
  selectedIcon: IconSelection,
): IconSelection {
  if (state.status === "saving") {
    return state.pendingIcon;
  }
  if (state.status === "settled") {
    return state.settledIcon;
  }
  return selectedIcon;
}
