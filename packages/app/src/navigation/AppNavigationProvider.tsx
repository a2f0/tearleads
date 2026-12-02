import {
  type LauncherNavigationActions,
  type LauncherNavigationState,
  type LauncherRoute,
  useLauncherNavigationActions,
  useLauncherNavigationState,
} from "@tearleads/windowing";
import { useMemo } from "react";
import { isMiniAppId, type MiniAppId } from "../mini-apps/types";

// The windowing launcher's navigation, bound to the app's mini-app ids. The
// shell mounts it per pane with the windowing package's WindowingAppLauncher.

export function useAppNavigationActions(): LauncherNavigationActions<MiniAppId> {
  return useLauncherNavigationActions();
}

interface AppNavigationState extends Omit<LauncherNavigationState, "route"> {
  route: LauncherRoute<MiniAppId>;
}

export function useAppNavigationState(): AppNavigationState {
  const state = useLauncherNavigationState();
  return useMemo(() => {
    const { appId, pathSegments } = state.route;
    return {
      ...state,
      route: isMiniAppId(appId)
        ? { appId, pathSegments }
        : { appId: null, pathSegments },
    };
  }, [state]);
}
