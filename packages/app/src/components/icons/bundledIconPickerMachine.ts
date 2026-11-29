export type BundledIconPickerState =
  | { readonly status: "idle" }
  | {
      readonly baseSelectedSlug: string;
      readonly pendingSlug: string;
      readonly requestId: number;
      readonly status: "saving";
    }
  | {
      readonly baseSelectedSlug: string;
      readonly settledSlug: string;
      readonly status: "settled";
    }
  | {
      readonly message: string;
      readonly status: "error";
    };

export type BundledIconPickerEvent =
  | {
      readonly baseSelectedSlug: string;
      readonly requestId: number;
      readonly slug: string;
      readonly type: "start";
    }
  | {
      readonly currentSelectedSlug: string;
      readonly requestId: number;
      readonly type: "succeed";
    }
  | {
      readonly message: string;
      readonly requestId: number;
      readonly type: "fail";
    }
  | { readonly selectedSlug: string; readonly type: "sync-prop" }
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
        baseSelectedSlug: event.baseSelectedSlug,
        pendingSlug: event.slug,
        requestId: event.requestId,
        status: "saving",
      };
    case "succeed":
      if (state.status !== "saving" || state.requestId !== event.requestId) {
        return state;
      }
      if (
        event.currentSelectedSlug === state.pendingSlug ||
        event.currentSelectedSlug !== state.baseSelectedSlug
      ) {
        return INITIAL_BUNDLED_ICON_PICKER_STATE;
      }
      return {
        baseSelectedSlug: state.baseSelectedSlug,
        settledSlug: state.pendingSlug,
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
        (state.settledSlug === event.selectedSlug ||
          event.selectedSlug !== state.baseSelectedSlug)
      ) {
        return INITIAL_BUNDLED_ICON_PICKER_STATE;
      }
      return state;
  }
}

export function getDisplayedBundledIconSlug(
  state: BundledIconPickerState,
  selectedSlug: string,
): string {
  if (state.status === "saving") {
    return state.pendingSlug;
  }
  if (state.status === "settled") {
    return state.settledSlug;
  }
  return selectedSlug;
}
