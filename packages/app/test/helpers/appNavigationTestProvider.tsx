import {
  type LauncherDefinition,
  LauncherNavigationProvider,
  type NavigationMode,
} from "@tearleads/windowing";
import type { PropsWithChildren } from "react";
import type { MiniAppId } from "../../src/mini-apps/types";

/**
 * A pane's launcher for a mini-app rendered on its own, inside the test's
 * WindowStateProvider: the windowing launcher over the given mini-apps in the
 * given layout, as the shell's WindowingAppLauncher mounts one per pane. A
 * launcher whose default windows are deferred also skips the URL's app.
 */
export function AppNavigationTestProvider({
  children,
  defaultWindowEnabled,
  launcher,
  mode,
  routeWindowEnabled = true,
}: PropsWithChildren<{
  defaultWindowEnabled?: boolean | undefined;
  launcher: LauncherDefinition<MiniAppId>;
  mode: NavigationMode;
  routeWindowEnabled?: boolean | undefined;
}>) {
  return (
    <LauncherNavigationProvider
      defaultWindowEnabled={defaultWindowEnabled}
      definition={launcher}
      mode={mode}
      routeWindowEnabled={defaultWindowEnabled !== false && routeWindowEnabled}
    >
      {children}
    </LauncherNavigationProvider>
  );
}
