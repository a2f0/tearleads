import {
  type NavigationMode,
  type WindowingAppConfig,
  WindowingAppProvider,
} from "@tearleads/windowing";
import { type PropsWithChildren, useMemo } from "react";
import { MINI_APP_LAUNCHER } from "../../../src/mini-apps/registry";

type PaneTestWindowingSections = Pick<
  WindowingAppConfig,
  "keyboardShortcuts" | "tray"
>;

export function createPaneTestWindowingConfig(
  navigationMode: NavigationMode,
  sections: PaneTestWindowingSections = {},
): WindowingAppConfig {
  return {
    ...sections,
    launcher: MINI_APP_LAUNCHER,
    navigation: {
      forcedMode: navigationMode,
      storageKey: "test.navigation.mode",
    },
  };
}

/**
 * The app's windowing layout above a pane rendered without Layout, which
 * Layout mounts with the app's config (see createAppWindowingConfig): here
 * just the app's mini-apps in the layout the test names, windowed by default.
 */
export function PaneWindowingTestProvider({
  children,
  navigationMode = "windowed",
}: PropsWithChildren<{ navigationMode?: NavigationMode | undefined }>) {
  const config = useMemo(
    () => createPaneTestWindowingConfig(navigationMode),
    [navigationMode],
  );
  return (
    <WindowingAppProvider config={config}>{children}</WindowingAppProvider>
  );
}
