import { useMiniAppRouteSegments } from "@tearleads/windowing";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type CalendarDisplayPreferences,
  type CalendarOverlayCategory,
  type CalendarViewMode,
  type CalendarWeekStart,
  ensureCalendarVisible,
  loadCalendarPreferences,
  saveCalendarPreferences,
  toggleHiddenCalendarId,
  toggleOverlayPreference,
} from "../model/calendarPreferences";

interface ScopedPreferencesState {
  readonly identityScope: string;
  readonly preferences: CalendarDisplayPreferences;
}

function useScopedCalendarPreferenceStore(identityScope: string) {
  const loadedForScope = useMemo(
    () => loadCalendarPreferences(identityScope),
    [identityScope],
  );
  const [state, setState] = useState<ScopedPreferencesState>(() => ({
    identityScope,
    preferences: loadedForScope,
  }));

  const preferences =
    state.identityScope === identityScope ? state.preferences : loadedForScope;

  const latestRef = useRef<ScopedPreferencesState>({
    identityScope,
    preferences,
  });
  latestRef.current = { identityScope, preferences };

  const updatePreferences = useCallback(
    (
      updater: (
        current: CalendarDisplayPreferences,
      ) => CalendarDisplayPreferences,
    ) => {
      const current =
        latestRef.current.identityScope === identityScope
          ? latestRef.current.preferences
          : loadedForScope;
      const next = updater(current);
      if (next === current) {
        return;
      }
      latestRef.current = { identityScope, preferences: next };
      saveCalendarPreferences(identityScope, next);
      setState({ identityScope, preferences: next });
    },
    [identityScope, loadedForScope],
  );

  return { preferences, updatePreferences };
}

/**
 * Manages per-identity Calendar display preferences with memoized fallback on
 * identity transitions (stable reference across renders, no stale commit) and
 * side-effect-free state updaters. Also honors `calendars/<localId>` deep links
 * by un-hiding the requested calendar and clearing the route segments.
 */
export function useCalendarPreferences(identityScope: string) {
  const { preferences, updatePreferences } =
    useScopedCalendarPreferenceStore(identityScope);

  const revealCalendar = useCallback(
    (calendarLocalId: string) =>
      updatePreferences((current) =>
        ensureCalendarVisible(current, calendarLocalId),
      ),
    [updatePreferences],
  );

  const { pathSegments, setPathSegments } = useMiniAppRouteSegments("calendar");
  useEffect(() => {
    if (pathSegments[0] === "calendars" && pathSegments[1]) {
      revealCalendar(pathSegments[1]);
      setPathSegments([], { replace: true });
    }
  }, [pathSegments, revealCalendar, setPathSegments]);

  const setView = useCallback(
    (view: CalendarViewMode) =>
      updatePreferences((current) =>
        current.view === view ? current : { ...current, view },
      ),
    [updatePreferences],
  );
  const setWeekStartsOn = useCallback(
    (weekStartsOn: CalendarWeekStart) =>
      updatePreferences((current) =>
        current.weekStartsOn === weekStartsOn
          ? current
          : { ...current, weekStartsOn },
      ),
    [updatePreferences],
  );
  const toggleCalendarVisibility = useCallback(
    (calendarLocalId: string) =>
      updatePreferences((current) =>
        toggleHiddenCalendarId(current, calendarLocalId),
      ),
    [updatePreferences],
  );
  const toggleOverlay = useCallback(
    (category: CalendarOverlayCategory) =>
      updatePreferences((current) =>
        toggleOverlayPreference(current, category),
      ),
    [updatePreferences],
  );

  return {
    preferences,
    revealCalendar,
    setView,
    setWeekStartsOn,
    toggleCalendarVisibility,
    toggleOverlay,
  };
}
