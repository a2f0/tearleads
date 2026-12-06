import { type MutableRefObject, useCallback, useMemo, useState } from "react";
import {
  createNavigationHistoryEntryKey,
  getNavigationHistoryAvailability,
  type NavigationHistoryAvailability,
} from "./navigationHistory";
import type { NavigationMode } from "./navigationMode";
import { LAUNCHER_HOME_PATH, type LauncherRoute } from "./routePaths";

export interface MemoryRoutedHistoryEntry {
  readonly entryKey: string;
  readonly path: string;
  readonly route: LauncherRoute;
}

export interface MemoryRoutedHistoryState {
  readonly entries: readonly [
    MemoryRoutedHistoryEntry,
    ...MemoryRoutedHistoryEntry[],
  ];
  readonly index: number;
}

export function createInitialMemoryRoutedHistory(
  initialRoute: LauncherRoute = { appId: null, pathSegments: [] },
  initialPath: string = LAUNCHER_HOME_PATH,
): MemoryRoutedHistoryState {
  return {
    entries: [
      {
        entryKey: createNavigationHistoryEntryKey(),
        path: initialPath,
        route: initialRoute,
      },
    ],
    index: 0,
  };
}

export function navigateMemoryRoutedHistory(
  state: MemoryRoutedHistoryState,
  input: {
    readonly path: string;
    readonly replace?: boolean | undefined;
    readonly route: LauncherRoute;
  },
): MemoryRoutedHistoryState {
  const current = state.entries[state.index] ?? state.entries[0];
  const shouldReplace = Boolean(input.replace) || current.path === input.path;

  if (shouldReplace) {
    const replacement: MemoryRoutedHistoryEntry = {
      entryKey: current.entryKey,
      path: input.path,
      route: input.route,
    };
    const [first, ...rest] = state.entries.map((entry, idx) =>
      idx === state.index ? replacement : entry,
    );
    return {
      entries: first ? [first, ...rest] : [replacement],
      index: state.index,
    };
  }

  const nextEntry: MemoryRoutedHistoryEntry = {
    entryKey: createNavigationHistoryEntryKey(),
    path: input.path,
    route: input.route,
  };
  const [first, ...rest] = state.entries.slice(0, state.index + 1);
  const nextEntries: readonly [
    MemoryRoutedHistoryEntry,
    ...MemoryRoutedHistoryEntry[],
  ] = first ? [first, ...rest, nextEntry] : [nextEntry];
  return {
    entries: nextEntries,
    index: nextEntries.length - 1,
  };
}

export function stepMemoryRoutedHistory(
  state: MemoryRoutedHistoryState,
  delta: -1 | 1,
): MemoryRoutedHistoryState {
  const nextIndex = state.index + delta;
  if (nextIndex < 0 || nextIndex >= state.entries.length) {
    return state;
  }
  return {
    ...state,
    index: nextIndex,
  };
}

export function getMemoryRoutedHistoryAvailability(
  state: MemoryRoutedHistoryState,
): NavigationHistoryAvailability {
  return getNavigationHistoryAvailability({
    entries: state.entries.length,
    index: state.index,
  });
}

export function useMemoryRouteController({
  mode,
  runtimeRef,
}: {
  readonly mode: NavigationMode;
  readonly runtimeRef: MutableRefObject<{ readonly mode: NavigationMode }>;
}) {
  const [state, setState] = useState<MemoryRoutedHistoryState>(
    createInitialMemoryRoutedHistory,
  );
  const navigateRoutedPath = useCallback(
    ({
      path,
      replace = false,
      route,
    }: {
      readonly path: string;
      readonly replace?: boolean | undefined;
      readonly route: LauncherRoute;
    }) => {
      if (runtimeRef.current.mode !== "routed") {
        return;
      }
      setState((current) =>
        navigateMemoryRoutedHistory(current, { path, replace, route }),
      );
    },
    [runtimeRef],
  );
  const goBack = useCallback(() => {
    if (runtimeRef.current.mode !== "routed") {
      return;
    }
    setState((current) => stepMemoryRoutedHistory(current, -1));
  }, [runtimeRef]);
  const goForward = useCallback(() => {
    if (runtimeRef.current.mode !== "routed") {
      return;
    }
    setState((current) => stepMemoryRoutedHistory(current, 1));
  }, [runtimeRef]);
  const activeEntry = state.entries[state.index] ?? state.entries[0];
  const history = useMemo(
    () => getMemoryRoutedHistoryAvailability(state),
    [state],
  );

  return {
    goBack,
    goForward,
    history,
    historyEntryKey: mode === "routed" ? activeEntry.entryKey : null,
    navigateRoutedPath,
    route: activeEntry.route,
  };
}
