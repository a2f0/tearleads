import {
  type NavigationMode,
  useOptionalLauncherNavigationState,
} from "@tearleads/windowing";
import { isCapacitor } from "../host/isCapacitor";
import { useAppHostConfig } from "../providers/host/AppHostConfigProvider";

interface LayoutChoice {
  /** A host that fixes the windowed layout keeps windows on offer. */
  allowWindowed: boolean;
  /** The layout showing. */
  mode: NavigationMode;
}

/**
 * What the windowing package's layout controls (the tray's
 * `NavigationModeSwitch` and Settings' `NavigationModeChoices`) need from the
 * app, or `null` where the app offers no layout choice: outside a launcher,
 * and in the native Capacitor app, where the windowed layout is not an
 * appropriate choice.
 */
export function useLayoutChoice(): LayoutChoice | null {
  const navigation = useOptionalLauncherNavigationState();
  const { navigationMode } = useAppHostConfig();
  if (!navigation || isCapacitor()) {
    return null;
  }
  return {
    allowWindowed: navigationMode === "windowed",
    mode: navigation.mode,
  };
}
