import {
  loadStoredPreference,
  saveStoredPreference,
} from "../../../utils/storedPreference";

export type CalendarViewMode = "agenda" | "day" | "month" | "week";
export type CalendarOverlayCategory = "birthday" | "expiration" | "todo_due";
export type CalendarWeekStart = 0 | 1;

export interface CalendarOverlayPreferences {
  readonly birthday: boolean;
  readonly expiration: boolean;
  readonly todo_due: boolean;
}

export interface CalendarDisplayPreferences {
  readonly hiddenCalendarIds: ReadonlyArray<string>;
  readonly overlays: CalendarOverlayPreferences;
  readonly view: CalendarViewMode;
  readonly weekStartsOn: CalendarWeekStart;
}

export const DEFAULT_CALENDAR_PREFERENCES: CalendarDisplayPreferences = {
  hiddenCalendarIds: [],
  overlays: {
    birthday: true,
    expiration: true,
    todo_due: true,
  },
  view: "month",
  weekStartsOn: 0,
};

const VALID_VIEWS: ReadonlySet<string> = new Set<CalendarViewMode>([
  "agenda",
  "day",
  "month",
  "week",
]);

function isCalendarViewMode(value: unknown): value is CalendarViewMode {
  return typeof value === "string" && VALID_VIEWS.has(value);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function calendarPreferencesStorageKey(identityScope: string): string {
  return `tearleads.calendar:prefs:${identityScope}`;
}

export function parseCalendarPreferences(
  stored: string | null,
): CalendarDisplayPreferences {
  if (!stored) {
    return DEFAULT_CALENDAR_PREFERENCES;
  }
  try {
    const parsed: unknown = JSON.parse(stored);
    if (!isPlainRecord(parsed)) {
      return DEFAULT_CALENDAR_PREFERENCES;
    }
    const {
      hiddenCalendarIds: rawHidden,
      overlays: rawOverlaysCandidate,
      view: rawView,
      weekStartsOn: rawWeekStart,
    } = parsed;
    const hiddenCalendarIds = Array.isArray(rawHidden)
      ? Array.from(
          new Set(
            rawHidden.filter(
              (entry): entry is string =>
                typeof entry === "string" && entry.length > 0,
            ),
          ),
        ).sort()
      : [];
    const rawOverlays = isPlainRecord(rawOverlaysCandidate)
      ? rawOverlaysCandidate
      : {};
    const {
      birthday: rawBirthday,
      expiration: rawExpiration,
      todo_due: rawTodoDue,
    } = rawOverlays;
    const weekStartsOn: CalendarWeekStart = rawWeekStart === 1 ? 1 : 0;
    const view = isCalendarViewMode(rawView) ? rawView : "month";
    return {
      hiddenCalendarIds,
      overlays: {
        birthday: readBoolean(rawBirthday, true),
        expiration: readBoolean(rawExpiration, true),
        todo_due: readBoolean(rawTodoDue, true),
      },
      view,
      weekStartsOn,
    };
  } catch {
    return DEFAULT_CALENDAR_PREFERENCES;
  }
}

export function loadCalendarPreferences(
  identityScope: string,
): CalendarDisplayPreferences {
  return loadStoredPreference(
    calendarPreferencesStorageKey(identityScope),
    parseCalendarPreferences,
  );
}

export function saveCalendarPreferences(
  identityScope: string,
  preferences: CalendarDisplayPreferences,
): void {
  saveStoredPreference(
    calendarPreferencesStorageKey(identityScope),
    JSON.stringify(preferences),
  );
}

export function toggleHiddenCalendarId(
  preferences: CalendarDisplayPreferences,
  calendarLocalId: string,
): CalendarDisplayPreferences {
  const hidden = new Set(preferences.hiddenCalendarIds);
  if (hidden.has(calendarLocalId)) {
    hidden.delete(calendarLocalId);
  } else {
    hidden.add(calendarLocalId);
  }
  return {
    ...preferences,
    hiddenCalendarIds: Array.from(hidden).sort(),
  };
}

export function ensureCalendarVisible(
  preferences: CalendarDisplayPreferences,
  calendarLocalId: string,
): CalendarDisplayPreferences {
  if (!preferences.hiddenCalendarIds.includes(calendarLocalId)) {
    return preferences;
  }
  return {
    ...preferences,
    hiddenCalendarIds: preferences.hiddenCalendarIds.filter(
      (id) => id !== calendarLocalId,
    ),
  };
}

export function toggleOverlayPreference(
  preferences: CalendarDisplayPreferences,
  category: CalendarOverlayCategory,
): CalendarDisplayPreferences {
  return {
    ...preferences,
    overlays: {
      ...preferences.overlays,
      [category]: !preferences.overlays[category],
    },
  };
}
