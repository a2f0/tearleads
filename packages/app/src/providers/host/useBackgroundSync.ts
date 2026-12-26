import { useCallback, useMemo } from "react";
import {
  type BackgroundSyncState,
  deriveBackgroundSyncState,
  INITIAL_BACKGROUND_SYNC_STATE,
} from "../../host/BackgroundSyncState";
import { useOptionalLocalKeyringLock } from "../local-keyring/LocalKeyringLockProvider";
import { useTearleadsExternalValue } from "../sdk/useTearleadsSubscription";
import { useAppHostConfig } from "./AppHostConfigProvider";

const NOOP_SUBSCRIBE = () => () => undefined;
const FALSE_SNAPSHOT = () => false;

export interface UseBackgroundSyncResult {
  readonly available: boolean;
  readonly pinCodeEnabled: boolean;
  readonly setEnabled: (enabled: boolean) => Promise<void>;
  readonly state: BackgroundSyncState;
}

/**
 * Exposes the host's native background sync opt-in state combined with the
 * active PIN-lock flag via {@link deriveBackgroundSyncState}.
 */
export function useBackgroundSync(): UseBackgroundSyncResult {
  const { backgroundSyncController } = useAppHostConfig();
  const localKeyringLock = useOptionalLocalKeyringLock();
  const pinCodeEnabled = localKeyringLock?.pinCodeEnabled ?? false;

  const subscribe = backgroundSyncController?.subscribe ?? NOOP_SUBSCRIBE;
  const getSnapshot = backgroundSyncController?.isEnabled ?? FALSE_SNAPSHOT;
  const userEnabled = useTearleadsExternalValue(subscribe, getSnapshot);

  const state = useMemo(
    () =>
      backgroundSyncController
        ? deriveBackgroundSyncState({ pinCodeEnabled, userEnabled })
        : INITIAL_BACKGROUND_SYNC_STATE,
    [backgroundSyncController, pinCodeEnabled, userEnabled],
  );

  const setEnabled = useCallback(
    async (enabled: boolean) => {
      if (!backgroundSyncController) return;
      await backgroundSyncController.setEnabled(enabled);
    },
    [backgroundSyncController],
  );

  return {
    available: backgroundSyncController !== undefined,
    pinCodeEnabled,
    setEnabled,
    state,
  };
}
