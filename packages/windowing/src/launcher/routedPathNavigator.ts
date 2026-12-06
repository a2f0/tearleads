import {
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { LauncherDefinition } from "./launcherDefinition";
import {
  createNavigationHistoryEntryKey,
  createNavigationHistoryState,
  DEFAULT_NAVIGATION_HISTORY_CURSOR,
  getNavigationHistoryAvailability,
  getNextNavigationHistoryCursor,
  type NavigationHistoryEntry,
  readNavigationHistoryCursor,
  readNavigationHistoryEntryKey,
} from "./navigationHistory";
import type { NavigationMode } from "./navigationMode";
import { type LauncherRoute, parseLauncherRoute } from "./routePaths";

interface RoutedNavigationRuntime {
  mode: NavigationMode;
}

interface RoutedPathNavigatorInput {
  path: string;
  replace?: boolean | undefined;
  route: LauncherRoute;
}

function pushWindowHistoryEntry(entry: NavigationHistoryEntry, path: string) {
  const state = createNavigationHistoryState(
    window.history.state,
    entry.cursor,
    entry.entryKey,
  );
  window.history.pushState(state, "", path);
}

function replaceWindowHistoryEntry(
  entry: NavigationHistoryEntry,
  path?: string,
) {
  const state = createNavigationHistoryState(
    window.history.state,
    entry.cursor,
    entry.entryKey,
  );
  if (path === undefined) {
    window.history.replaceState(state, "");
    return;
  }

  window.history.replaceState(state, "", path);
}

function readWindowHistoryEntry(): NavigationHistoryEntry {
  return {
    cursor:
      readNavigationHistoryCursor(window.history.state) ??
      DEFAULT_NAVIGATION_HISTORY_CURSOR,
    entryKey:
      readNavigationHistoryEntryKey(window.history.state) ??
      createNavigationHistoryEntryKey(),
  };
}

function ensureWindowHistoryEntry(
  fallbackEntryKey: string,
): NavigationHistoryEntry {
  const existingCursor = readNavigationHistoryCursor(window.history.state);
  const existingEntryKey = readNavigationHistoryEntryKey(window.history.state);
  const entry: NavigationHistoryEntry = {
    cursor: existingCursor ?? DEFAULT_NAVIGATION_HISTORY_CURSOR,
    entryKey: existingEntryKey ?? fallbackEntryKey,
  };
  if (existingCursor === null || existingEntryKey === null) {
    replaceWindowHistoryEntry(entry);
  }

  return entry;
}

function resolvePoppedWindowHistoryEntry(
  state: unknown,
): NavigationHistoryEntry {
  const existingCursor = readNavigationHistoryCursor(state);
  const existingEntryKey = readNavigationHistoryEntryKey(state);
  const entry: NavigationHistoryEntry = {
    cursor: existingCursor ?? DEFAULT_NAVIGATION_HISTORY_CURSOR,
    entryKey: existingEntryKey ?? createNavigationHistoryEntryKey(),
  };
  if (existingEntryKey === null) {
    replaceWindowHistoryEntry(entry);
  }

  return entry;
}

function useRoutedHistoryStepActions(
  historyEntryRef: MutableRefObject<NavigationHistoryEntry>,
  setHistoryEntry: (entry: NavigationHistoryEntry) => void,
) {
  const goBack = useCallback(() => {
    const current = historyEntryRef.current;
    if (current.cursor.index > 0) {
      setHistoryEntry({
        ...current,
        cursor: {
          ...current.cursor,
          index: current.cursor.index - 1,
        },
      });
      window.history.back();
    }
  }, [historyEntryRef, setHistoryEntry]);
  const goForward = useCallback(() => {
    const current = historyEntryRef.current;
    const { entries, index } = current.cursor;
    if (index < entries - 1) {
      setHistoryEntry({
        ...current,
        cursor: {
          ...current.cursor,
          index: index + 1,
        },
      });
      window.history.forward();
    }
  }, [historyEntryRef, setHistoryEntry]);

  return { goBack, goForward };
}

function useRoutedPathNavigator({
  historyEntryRef,
  runtimeRef,
  setHistoryEntry,
  setRoute,
}: {
  historyEntryRef: MutableRefObject<NavigationHistoryEntry>;
  runtimeRef: MutableRefObject<RoutedNavigationRuntime>;
  setHistoryEntry: (entry: NavigationHistoryEntry) => void;
  setRoute: Dispatch<SetStateAction<LauncherRoute>>;
}) {
  return useCallback(
    ({ path, replace = false, route }: RoutedPathNavigatorInput) => {
      if (runtimeRef.current.mode !== "routed") {
        return;
      }

      setRoute(route);
      const currentEntry = historyEntryRef.current;
      const shouldReplace = replace || window.location.pathname === path;
      if (shouldReplace) {
        replaceWindowHistoryEntry(currentEntry, path);
        return;
      }

      const nextCursor = getNextNavigationHistoryCursor(currentEntry.cursor);
      const nextEntry: NavigationHistoryEntry = {
        cursor: nextCursor,
        entryKey: createNavigationHistoryEntryKey(),
      };
      replaceWindowHistoryEntry({
        cursor: {
          entries: nextCursor.entries,
          index: currentEntry.cursor.index,
        },
        entryKey: currentEntry.entryKey,
      });
      setHistoryEntry(nextEntry);
      pushWindowHistoryEntry(nextEntry, path);
    },
    [historyEntryRef, runtimeRef, setHistoryEntry, setRoute],
  );
}

const EMPTY_BROWSER_ROUTE: LauncherRoute = { appId: null, pathSegments: [] };

function readCurrentRoute(definition: LauncherDefinition): LauncherRoute {
  return parseLauncherRoute(window.location.pathname, definition);
}

export function useBrowserRouteController({
  definition,
  enabled,
  mode,
  runtimeRef,
}: {
  readonly definition: LauncherDefinition;
  readonly enabled: boolean;
  readonly mode: NavigationMode;
  readonly runtimeRef: MutableRefObject<{
    readonly definition: LauncherDefinition;
    readonly mode: NavigationMode;
  }>;
}) {
  const [route, setRoute] = useState<LauncherRoute>(() =>
    enabled ? readCurrentRoute(definition) : EMPTY_BROWSER_ROUTE,
  );
  const [historyEntry, setHistoryEntryState] = useState<NavigationHistoryEntry>(
    () =>
      enabled
        ? readWindowHistoryEntry()
        : {
            cursor: DEFAULT_NAVIGATION_HISTORY_CURSOR,
            entryKey: createNavigationHistoryEntryKey(),
          },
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
    if (!enabled || mode !== "routed") {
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
  }, [enabled, mode, runtimeRef, setHistoryEntry]);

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
    navigateRoutedPath,
    route,
  };
}
