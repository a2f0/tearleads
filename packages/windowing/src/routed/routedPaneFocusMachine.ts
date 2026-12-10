export type RoutedPanePendingFocusState =
  | { readonly status: "idle" }
  | {
      readonly appId: string;
      readonly status: "rail-switch";
      readonly token: number;
    }
  | { readonly status: "history-step"; readonly token: number };

export type RoutedPanePendingFocusEvent =
  | {
      readonly appId: string;
      readonly token: number;
      readonly type: "rail-navigate";
    }
  | { readonly token: number; readonly type: "history-navigate" }
  | { readonly type: "route-settled" }
  | { readonly token: number; readonly type: "expired" }
  | { readonly type: "reset" };

export const INITIAL_ROUTED_PANE_PENDING_FOCUS: RoutedPanePendingFocusState = {
  status: "idle",
};

export type PendingFocusAction = "none" | "rail-switch" | "history-step";

export function resolvePendingFocusAction(
  state: RoutedPanePendingFocusState,
  activeAppId: string,
): PendingFocusAction {
  if (state.status === "rail-switch" && state.appId === activeAppId) {
    return "rail-switch";
  }
  if (state.status === "history-step") {
    return "history-step";
  }
  return "none";
}

export function transitionRoutedPanePendingFocus(
  state: RoutedPanePendingFocusState,
  event: RoutedPanePendingFocusEvent,
): RoutedPanePendingFocusState {
  switch (event.type) {
    case "rail-navigate":
      return {
        appId: event.appId,
        status: "rail-switch",
        token: event.token,
      };
    case "history-navigate":
      return { status: "history-step", token: event.token };
    case "route-settled":
    case "reset":
      return INITIAL_ROUTED_PANE_PENDING_FOCUS;
    case "expired":
      return state.status !== "idle" && state.token === event.token
        ? INITIAL_ROUTED_PANE_PENDING_FOCUS
        : state;
  }
}
