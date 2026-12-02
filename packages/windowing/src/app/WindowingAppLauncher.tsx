import { type PropsWithChildren, useMemo } from "react";
import { LauncherNavigationProvider } from "../launcher/LauncherNavigationProvider";
import type { LauncherDefinition } from "../launcher/launcherDefinition";
import { WindowStateProvider } from "../window/WindowStateProvider";
import { useWindowingApp } from "./WindowingAppProvider";
import { resolveWindowPlacement } from "./windowingAppConfig";

interface WindowingAppLauncherProps extends PropsWithChildren {
  /** Defers the default windows while false, as in a hidden workspace. */
  defaultWindowEnabled?: boolean | undefined;
  /**
   * The mini-apps this launcher opens, such as the app's with another home.
   * Defaults to the config's `launcher`.
   */
  definition?: LauncherDefinition | undefined;
  /**
   * Whether windowed mode opens the app the browser's URL names. Defaults to
   * true; where several launchers share a page, enable it for one.
   */
  routeWindowEnabled?: boolean | undefined;
}

/**
 * One desktop or routed shell of a {@link WindowingAppProvider}'s app: its
 * window state and a launcher of the config's mini-apps in the app's layout,
 * opening new windows as the config's `windows` says. Mount one per pane.
 */
export function WindowingAppLauncher({
  children,
  defaultWindowEnabled,
  definition,
  routeWindowEnabled,
}: WindowingAppLauncherProps) {
  const { config, mode } = useWindowingApp();
  const placeWindow = useMemo(
    () => resolveWindowPlacement(config.windows),
    [config.windows],
  );
  return (
    <WindowStateProvider>
      <LauncherNavigationProvider
        defaultWindowEnabled={defaultWindowEnabled}
        definition={definition ?? config.launcher}
        mode={mode}
        placeWindow={placeWindow}
        routeWindowEnabled={routeWindowEnabled}
      >
        {children}
      </LauncherNavigationProvider>
    </WindowStateProvider>
  );
}
