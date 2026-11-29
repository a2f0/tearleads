import {
  type MutableRefObject,
  type PropsWithChildren,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createRequiredContext } from "../createRequiredContext";
import {
  useWindowActions,
  useWindowStateData,
  type WindowStateActions,
  type WindowStateData,
} from "../window/WindowStateProvider";
import {
  type LauncherDefinition,
  resolveLauncherHomeAppId,
} from "./launcherDefinition";
import { useMiniAppWindowRouteSegments } from "./MiniAppRouteSegmentsContext";
import {
  getNavigationHistoryAvailability,
  type NavigationHistoryAvailability,
  type NavigationHistoryEntry,
} from "./navigationHistory";
import type { NavigationMode } from "./navigationMode";
import {
  type OpenMiniAppRequest,
  openMiniAppWindow,
  type PlaceMiniAppWindow,
} from "./openMiniAppWindow";
import {
  ensureWindowHistoryEntry,
  readWindowHistoryEntry,
  resolvePoppedWindowHistoryEntry,
  useRoutedHistoryStepActions,
  useRoutedPathNavigator,
} from "./routedPathNavigator";
import {
  buildMiniAppPath,
  LAUNCHER_HOME_PATH,
  type LauncherRoute,
  parseLauncherRoute,
} from "./routePaths";
import { useWindowedEntryWindows } from "./useWindowedEntryWindows";

export interface LauncherNavigationActions<AppId extends string = string> {
  getMiniAppHref: (
    appId: AppId,
    pathSegments?: ReadonlyArray<string> | undefined,
  ) => string;
  goBack: () => void;
  goForward: () => void;
  navigateMiniAppRoute: (input: {
    appId: AppId;
    pathSegments?: ReadonlyArray<string> | undefined;
    replace?: boolean | undefined;
  }) => void;
  navigateHome: (input?: { replace?: boolean | undefined }) => void;
  // Returns the window the app opened in or was raised to, or null when the
  // routed shell shows it instead.
  openMiniApp: (request: OpenMiniAppRequest<AppId>) => string | null;
}

export interface LauncherNavigationState<AppId extends string = string> {
  definition: LauncherDefinition<AppId>;
  history: NavigationHistoryAvailability;
  /**
   * Opaque key identifying the active browser history entry in `routed` mode
   * (`null` in `windowed` mode). Fresh on push, preserved on replace, and
   * restored on Back/Forward.
   */
  historyEntryKey: string | null;
  mode: NavigationMode;
  route: LauncherRoute<AppId>;
}

interface LauncherNavigationProviderProps extends PropsWithChildren {
  /** Defers the default windows while false, for example in a hidden workspace. */
  defaultWindowEnabled?: boolean | undefined;
  definition: LauncherDefinition;
  mode: NavigationMode;
  /**
   * Places each new window, for a host that opens its apps at their own
   * positions or sizes. Read when a window opens.
   */
  placeWindow?: PlaceMiniAppWindow | undefined;
  /**
   * Whether windowed mode opens the app the browser's URL names. Defaults to
   * true; a host with several launchers on one page enables it for one.
   */
  routeWindowEnabled?: boolean | undefined;
}

interface LauncherNavigationRuntime {
  actions: Pick<
    WindowStateActions,
    "bringToFront" | "create" | "restore" | "updateRoute"
  >;
  definition: LauncherDefinition;
  mode: NavigationMode;
  placeWindow: PlaceMiniAppWindow | undefined;
  windows: WindowStateData["windows"];
}

const launcherNavigationActionsContext =
  createRequiredContext<LauncherNavigationActions>(
    "useLauncherNavigationActions requires LauncherNavigationProvider.",
  );
const launcherNavigationStateContext =
  createRequiredContext<LauncherNavigationState>(
    "useLauncherNavigationState requires LauncherNavigationProvider.",
  );
const EMPTY_ROUTE_SEGMENTS: ReadonlyArray<string> = [];

function readCurrentRoute(definition: LauncherDefinition): LauncherRoute {
  return parseLauncherRoute(window.location.pathname, definition);
}

function LauncherNavigationWindowRuntimeBridge({
  defaultWindowEnabled,
  definition,
  mode,
  openMiniApp,
  placeWindow,
  routeWindowEnabled,
  runtimeRef,
}: {
  defaultWindowEnabled: boolean;
  definition: LauncherDefinition;
  mode: NavigationMode;
  openMiniApp: LauncherNavigationActions["openMiniApp"];
  placeWindow: PlaceMiniAppWindow | undefined;
  routeWindowEnabled: boolean;
  runtimeRef: MutableRefObject<LauncherNavigationRuntime>;
}) {
  const { bringToFront, create, restore, updateRoute } = useWindowActions();
  const { windows } = useWindowStateData();

  useEffect(() => {
    runtimeRef.current = {
      actions: { bringToFront, create, restore, updateRoute },
      definition,
      mode,
      placeWindow,
      windows,
    };
  }, [
    bringToFront,
    create,
    definition,
    mode,
    placeWindow,
    restore,
    runtimeRef,
    updateRoute,
    windows,
  ]);

  useWindowedEntryWindows({
    defaultWindowEnabled,
    definition,
    mode,
    openMiniApp,
    routeWindowEnabled,
    windowCount: windows.length,
  });

  return null;
}

function useLauncherRouteController({
  definition,
  mode,
  runtimeRef,
}: {
  definition: LauncherDefinition;
  mode: NavigationMode;
  runtimeRef: MutableRefObject<LauncherNavigationRuntime>;
}) {
  const [route, setRoute] = useState<LauncherRoute>(() =>
    readCurrentRoute(definition),
  );
  const [historyEntry, setHistoryEntryState] = useState<NavigationHistoryEntry>(
    readWindowHistoryEntry,
  );
  const historyEntryRef = useRef(historyEntry);
  const setHistoryEntry = useCallback((entry: NavigationHistoryEntry) => {
    historyEntryRef.current = entry;
    setHistoryEntryState(entry);
  }, []);
  const navigateRoutedPath = useRoutedPathNavigator({
    historyEntryRef,
    runtimeRef,
    setHistoryEntry,
    setRoute,
  });

  useEffect(() => {
    if (mode !== "routed") {
      return;
    }

    const handlePopState = (event: PopStateEvent) => {
      setHistoryEntry(resolvePoppedWindowHistoryEntry(event.state));
      setRoute(readCurrentRoute(runtimeRef.current.definition));
    };

    setHistoryEntry(ensureWindowHistoryEntry(historyEntryRef.current.entryKey));
    setRoute(readCurrentRoute(runtimeRef.current.definition));
    window.addEventListener("popstate", handlePopState);
    return () => window.removeEventListener("popstate", handlePopState);
  }, [mode, runtimeRef, setHistoryEntry]);

  const navigateMiniAppRoute = useCallback(
    ({
      appId,
      pathSegments = [],
      replace = false,
    }: {
      appId: string;
      pathSegments?: ReadonlyArray<string> | undefined;
      replace?: boolean | undefined;
    }) => {
      navigateRoutedPath({
        path: buildMiniAppPath(appId, pathSegments),
        replace,
        route: { appId, pathSegments: [...pathSegments] },
      });
    },
    [navigateRoutedPath],
  );
  const navigateHome = useCallback(
    ({ replace = false }: { replace?: boolean | undefined } = {}) => {
      navigateRoutedPath({
        path: LAUNCHER_HOME_PATH,
        replace,
        route: { appId: null, pathSegments: [] },
      });
    },
    [navigateRoutedPath],
  );

  const { goBack, goForward } = useRoutedHistoryStepActions(
    historyEntryRef,
    setHistoryEntry,
  );
  const history = useMemo(
    () => getNavigationHistoryAvailability(historyEntry.cursor),
    [historyEntry.cursor],
  );

  return {
    goBack,
    goForward,
    history,
    historyEntryKey: mode === "routed" ? historyEntry.entryKey : null,
    navigateHome,
    navigateMiniAppRoute,
    route,
  };
}

function useLauncherNavigationActionValue(
  runtimeRef: MutableRefObject<LauncherNavigationRuntime>,
  goBack: LauncherNavigationActions["goBack"],
  goForward: LauncherNavigationActions["goForward"],
  navigateHome: LauncherNavigationActions["navigateHome"],
  navigateMiniAppRoute: LauncherNavigationActions["navigateMiniAppRoute"],
): LauncherNavigationActions {
  const openMiniApp = useCallback(
    (request: OpenMiniAppRequest) => {
      const { actions, definition, mode, placeWindow, windows } =
        runtimeRef.current;
      if (mode === "routed") {
        const { appId, pathSegments } = request;
        navigateMiniAppRoute({ appId, pathSegments });
        return null;
      }
      return openMiniAppWindow({
        actions,
        definition,
        placeWindow,
        request,
        windows,
      });
    },
    [navigateMiniAppRoute, runtimeRef],
  );
  const getMiniAppHref = useCallback(buildMiniAppPath, []);
  return useMemo<LauncherNavigationActions>(
    () => ({
      getMiniAppHref,
      goBack,
      goForward,
      navigateHome,
      navigateMiniAppRoute,
      openMiniApp,
    }),
    [
      getMiniAppHref,
      goBack,
      goForward,
      navigateHome,
      navigateMiniAppRoute,
      openMiniApp,
    ],
  );
}

/**
 * Navigation for a launcher's mini-apps, in either mode. In `windowed` mode,
 * opening an app opens or raises its window (inside a
 * {@link WindowStateProvider}), and entering the mode opens the app the
 * browser's URL names; in `routed` mode it navigates the browser to the app's
 * route, `/app/<app id>/…`, which the routed shell shows.
 */
export function LauncherNavigationProvider({
  children,
  defaultWindowEnabled = true,
  definition,
  mode,
  placeWindow,
  routeWindowEnabled = true,
}: LauncherNavigationProviderProps) {
  const runtimeRef = useRef<LauncherNavigationRuntime>({
    actions: {
      bringToFront: () => {},
      create: () => "",
      restore: () => {},
      updateRoute: () => {},
    },
    definition,
    mode,
    placeWindow,
    windows: [],
  });
  const {
    goBack,
    goForward,
    history,
    historyEntryKey,
    navigateHome,
    navigateMiniAppRoute,
    route,
  } = useLauncherRouteController({
    definition,
    mode,
    runtimeRef,
  });
  const actions = useLauncherNavigationActionValue(
    runtimeRef,
    goBack,
    goForward,
    navigateHome,
    navigateMiniAppRoute,
  );
  const state = useMemo<LauncherNavigationState>(
    () => ({ definition, history, historyEntryKey, mode, route }),
    [definition, history, historyEntryKey, mode, route],
  );

  return (
    <launcherNavigationActionsContext.context.Provider value={actions}>
      <launcherNavigationStateContext.context.Provider value={state}>
        <LauncherNavigationWindowRuntimeBridge
          defaultWindowEnabled={defaultWindowEnabled}
          definition={definition}
          mode={mode}
          openMiniApp={actions.openMiniApp}
          placeWindow={placeWindow}
          routeWindowEnabled={routeWindowEnabled}
          runtimeRef={runtimeRef}
        />
        {children}
      </launcherNavigationStateContext.context.Provider>
    </launcherNavigationActionsContext.context.Provider>
  );
}

// The context names apps by their string ids. The actions accept a host's own
// narrower id type as they are; a host narrows the route's id with
// isLauncherAppId (or its own guard) to read it back as that type.
export const useLauncherNavigationActions =
  launcherNavigationActionsContext.useRequired;

export const useLauncherNavigationState =
  launcherNavigationStateContext.useRequired;

export const useOptionalLauncherNavigationState =
  launcherNavigationStateContext.useOptional;

/**
 * The route of `appId` where it is hosted: the browser route in the routed
 * shell, or its window's own route and Back stack in a window. Mini-apps read
 * this rather than branching on navigation mode.
 */
export function useMiniAppRouteSegments(appId: string) {
  const actions = launcherNavigationActionsContext.useOptional();
  const state = launcherNavigationStateContext.useOptional();
  const windowRoute = useMiniAppWindowRouteSegments(appId);
  const isGlobalRouted = actions !== null && state?.mode === "routed";
  const isRouted = isGlobalRouted || windowRoute !== null;
  const isActiveRoutedApp =
    isGlobalRouted &&
    (state.route.appId === appId ||
      (state.route.appId === null &&
        resolveLauncherHomeAppId(state.definition) === appId));
  const pathSegments =
    isGlobalRouted && state.route.appId === appId
      ? state.route.pathSegments
      : (windowRoute?.pathSegments ?? EMPTY_ROUTE_SEGMENTS);
  const historyEntryKey = isActiveRoutedApp ? state.historyEntryKey : null;
  const windowSetPathSegments = windowRoute?.setPathSegments;
  const setPathSegments = useCallback(
    (
      nextPathSegments: ReadonlyArray<string>,
      options: { replace?: boolean | undefined } = {},
    ) => {
      if (isGlobalRouted) {
        actions?.navigateMiniAppRoute({
          appId,
          pathSegments: nextPathSegments,
          ...(options.replace === undefined
            ? {}
            : { replace: options.replace }),
        });
        return;
      }

      windowSetPathSegments?.(nextPathSegments, options);
    },
    [actions, appId, isGlobalRouted, windowSetPathSegments],
  );
  // "Can this mini-app step back where it is hosted?" — browser history in the
  // routed shell, the window's own Back stack in a window. Mini-apps read this
  // rather than branching on navigation mode, so a detail surface that must
  // yield to a real Back affordance asks one question and gets the right answer
  // in both shells.
  const windowGoBack = windowRoute?.goBack;
  const canGoBack = isGlobalRouted
    ? state.history.canGoBack
    : (windowRoute?.canGoBack ?? false);
  const goBack = useCallback(() => {
    if (isGlobalRouted) {
      actions?.goBack();
      return;
    }

    windowGoBack?.();
  }, [actions, isGlobalRouted, windowGoBack]);

  return useMemo(
    () => ({
      canGoBack,
      goBack,
      historyEntryKey,
      isRouted,
      pathSegments,
      setPathSegments,
    }),
    [
      canGoBack,
      goBack,
      historyEntryKey,
      isRouted,
      pathSegments,
      setPathSegments,
    ],
  );
}
