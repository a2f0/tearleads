import { useMiniAppRouteSegments } from "@tearleads/windowing";
import { useCallback, useEffect, useRef, useState } from "react";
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

/**
 * Manages per-identity Calendar display preferences with synchronous identity
 * transitions (no stale commit on identity switch) and side-effect-free state
 * updaters. Also honors `calendars/<localId>` deep links by un-hiding the
 * requested calendar and clearing the route segments.
 */
export function useCalendarPreferences(identityScope: string) {
  const [state, setState] = useState<ScopedPreferencesState>(() => ({
    identityScope,
    preferences: loadCalendarPreferences(identityScope),
  }));

  const preferences =
    state.identityScope === identityScope
      ? state.preferences
      : loadCalendarPreferences(identityScope);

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
          : loadCalendarPreferences(identityScope);
      const next = updater(current);
      if (next === current) {
        return;
      }
      latestRef.current = { identityScope, preferences: next };
      saveCalendarPreferences(identityScope, next);
      setState({ identityScope, preferences: next });
    },
    [identityScope],
  );

  const { pathSegments, setPathSegments } = useMiniAppRouteSegments("calendar");
  useEffect(() => {
    if (pathSegments[0] === "calendars" && pathSegments[1]) {
      const targetId = pathSegments[1];
      updatePreferences((current) => ensureCalendarVisible(current, targetId));
      setPathSegments([], { replace: true });
    }
  }, [pathSegments, setPathSegments, updatePreferences]);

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
    setView,
    setWeekStartsOn,
    toggleCalendarVisibility,
    toggleOverlay,
  };
}
