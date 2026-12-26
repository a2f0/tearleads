/**
 * Closed state for the per-device background sync opt-in.
 *
 * - `"disabled"`: user preference is off (the default on every install).
 * - `"enabled"`: user opted in AND PIN lock is not active, so native
 *   background sync may seal a profile and run while the app is closed.
 * - `"blocked-by-pin"`: user had opted in, but PIN lock is enabled; all
 *   sealed background credentials are cleared so PIN protection is never
 *   weakened.
 */
export type BackgroundSyncState =
  | {
      readonly pinCodeEnabled: boolean;
      readonly status: "disabled";
      readonly userEnabled: false;
    }
  | {
      readonly pinCodeEnabled: false;
      readonly status: "enabled";
      readonly userEnabled: true;
    }
  | {
      readonly pinCodeEnabled: true;
      readonly status: "blocked-by-pin";
      readonly userEnabled: true;
    };

export const INITIAL_BACKGROUND_SYNC_STATE: BackgroundSyncState = {
  pinCodeEnabled: false,
  status: "disabled",
  userEnabled: false,
};

/** Derives the closed background sync state from the user opt-in and PIN-lock flag. */
export function deriveBackgroundSyncState(input: {
  readonly pinCodeEnabled: boolean;
  readonly userEnabled: boolean;
}): BackgroundSyncState {
  if (!input.userEnabled) {
    return {
      pinCodeEnabled: input.pinCodeEnabled,
      status: "disabled",
      userEnabled: false,
    };
  }
  if (input.pinCodeEnabled) {
    return {
      pinCodeEnabled: true,
      status: "blocked-by-pin",
      userEnabled: true,
    };
  }
  return {
    pinCodeEnabled: false,
    status: "enabled",
    userEnabled: true,
  };
}
