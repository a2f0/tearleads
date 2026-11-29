export type SavedIconOverrideState =
  | { readonly status: "idle" }
  | {
      readonly baseStoredIcon: string | null;
      readonly icon: string | null;
      readonly status: "override";
    };

export type SavedIconOverrideEvent =
  | { readonly type: "reset" }
  | {
      readonly baseStoredIcon: string | null;
      readonly currentStoredIcon: string | null;
      readonly icon: string | null;
      readonly type: "commit";
    }
  | { readonly storedIcon: string | null; readonly type: "sync-stored" };

export const INITIAL_SAVED_ICON_OVERRIDE_STATE: SavedIconOverrideState = {
  status: "idle",
};

export function transitionSavedIconOverride(
  state: SavedIconOverrideState,
  event: SavedIconOverrideEvent,
): SavedIconOverrideState {
  switch (event.type) {
    case "reset":
      return INITIAL_SAVED_ICON_OVERRIDE_STATE;
    case "commit":
      if (
        event.currentStoredIcon === event.icon ||
        event.currentStoredIcon !== event.baseStoredIcon
      ) {
        return INITIAL_SAVED_ICON_OVERRIDE_STATE;
      }
      return {
        baseStoredIcon: event.baseStoredIcon,
        icon: event.icon,
        status: "override",
      };
    case "sync-stored":
      if (
        state.status === "override" &&
        (event.storedIcon === state.icon ||
          event.storedIcon !== state.baseStoredIcon)
      ) {
        return INITIAL_SAVED_ICON_OVERRIDE_STATE;
      }
      return state;
  }
}
