import type { DocumentCalendarCategory } from "@tearleads/client-sdk";

export const CALENDAR_LABELS = {
  agendaEmpty: "No events in this date range.",
  agendaTodayEmpty: "No events",
  allDay: "All day",
  createCalendarAction: "New Calendar",
  createEventAction: "New Event",
  editCalendarAction: "Edit Calendar",
  editEventAction: "Edit Event",
  emptyCalendarsHint:
    "Create a calendar to start scheduling events, or browse dates from your vault below.",
  exportIcsAction: "Export .ics",
  importIcsAction: "Import .ics",
  importIcsHeading: "Import Calendar (.ics)",
  importIcsShortAction: "Import",
  itemBackAction: "Back to Calendar",
  itemLoading: "Loading item…",
  itemNotDownloaded: "This item isn't on this device yet.",
  myCalendarsHeading: "My Calendars",
  nextPeriod: "Next period",
  openInExplorer: "Open in Explorer",
  prevPeriod: "Previous period",
  readOnlyCalendar: "Read-only calendar",
  searchAriaLabel: "Search calendar events",
  searchEmptyHint: "No events or vault dates match your search.",
  searchNoMatches: "No matching events",
  searchPlaceholder: "Search events…",
  searchResultsRegion: "Calendar search results",
  searchSearching: "Searching…",
  searchSortDate: "Date",
  searchSortLabel: "Sort search results",
  searchSortRelevance: "Relevance",
  sharedCalendarsHeading: "Shared Calendars",
  title: "Calendar",
  todayAction: "Today",
  vaultHeading: "From Your Vault",
  weekStartMonday: "Mon",
  weekStartSunday: "Sun",
} as const;

export const CALENDAR_CATEGORY_LABELS: Readonly<
  Record<DocumentCalendarCategory, string>
> = {
  birthday: "Birthdays",
  event: "Event",
  expiration: "Expirations & Renewals",
  todo_due: "To-Do Due Dates",
};

export const CALENDAR_CATEGORY_BADGES: Readonly<
  Record<DocumentCalendarCategory, string>
> = {
  birthday: "Birthday",
  event: "Event",
  expiration: "Expiration",
  todo_due: "To-Do Due",
};
