import type { CalendarSourceRow } from "@tearleads/client-sdk";
import { type KeyboardEvent, type RefObject, useCallback } from "react";
import { MiniAppStatus } from "../../../components/mini-app/MiniAppLayout";
import { SearchHighlightedText } from "../../shared/search/SearchSnippet";
import { CALENDAR_CATEGORY_BADGES, CALENDAR_LABELS } from "../labels";
import type {
  CalendarSearchState,
  DisplayedCalendarSearchResults,
} from "./calendarSearchMachine";
import {
  type CalendarSearchDateGroup,
  type CalendarSearchSortMode,
  formatCalendarSearchDate,
  type ResolvedCalendarSearchMatch,
} from "./calendarSearchViewModel";

const RESULT_BUTTON_SELECTOR = "[data-keyboard-item-key]:not(:disabled)";

function formatMatchTime(match: ResolvedCalendarSearchMatch): string {
  const { occurrence } = match;
  if (occurrence.allDay || !occurrence.startTime) {
    return CALENDAR_LABELS.allDay;
  }
  return occurrence.endTime
    ? `${occurrence.startTime}–${occurrence.endTime}`
    : occurrence.startTime;
}

function formatSummaryLabel(params: {
  readonly displayed: DisplayedCalendarSearchResults;
  readonly isPendingDebounce: boolean;
  readonly isSettledCurrentQuery: boolean;
  readonly searchState: CalendarSearchState;
}): string {
  const { displayed, isPendingDebounce, isSettledCurrentQuery, searchState } =
    params;
  const isWaitingForResults =
    searchState.status === "searching" || isPendingDebounce;
  if (
    isWaitingForResults &&
    (displayed.displayedTotalCount === null ||
      (displayed.totalCount === 0 && !isSettledCurrentQuery))
  ) {
    return CALENDAR_LABELS.searchSearching;
  }
  if (
    searchState.status === "error" &&
    displayed.displayedTotalCount === null
  ) {
    return "";
  }
  if (displayed.totalCount === 0) {
    return CALENDAR_LABELS.searchNoMatches;
  }
  if (displayed.totalCount > displayed.items.length) {
    return `Showing top ${displayed.items.length} of ${displayed.totalCount} matches`;
  }
  return displayed.totalCount === 1
    ? "1 match"
    : `${displayed.totalCount} matches`;
}

function useSearchResultRowKeyDown(
  resultsContainerRef: RefObject<HTMLElement | null>,
  onFocusSearch: () => boolean,
) {
  return useCallback(
    (event: KeyboardEvent<HTMLButtonElement>) => {
      if (
        (event.key !== "ArrowDown" && event.key !== "ArrowUp") ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey
      ) {
        return;
      }
      const root = resultsContainerRef.current;
      if (!root) return;
      const buttons = Array.from(
        root.querySelectorAll<HTMLButtonElement>(RESULT_BUTTON_SELECTOR),
      );
      const currentIndex = buttons.indexOf(event.currentTarget);
      if (currentIndex === -1) return;
      event.preventDefault();
      if (event.key === "ArrowDown") {
        buttons[currentIndex + 1]?.focus();
        return;
      }
      if (currentIndex === 0) {
        onFocusSearch();
        return;
      }
      buttons[currentIndex - 1]?.focus();
    },
    [onFocusSearch, resultsContainerRef],
  );
}

function CalendarSearchResultRowButton(params: {
  readonly match: ResolvedCalendarSearchMatch;
  readonly onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
  readonly onSelectMatch: (match: ResolvedCalendarSearchMatch) => void;
  readonly showDate: boolean;
  readonly sourcesByLocalId: ReadonlyMap<string, CalendarSourceRow>;
  readonly todayIso: string;
}) {
  const {
    match,
    onKeyDown,
    onSelectMatch,
    showDate,
    sourcesByLocalId,
    todayIso,
  } = params;
  const { occurrence, row } = match;
  const source = sourcesByLocalId.get(row.localId);
  const badge =
    row.category === "event"
      ? (source?.title ?? row.documentTitle)
      : CALENDAR_CATEGORY_BADGES[row.category];
  const dateText = showDate
    ? `${formatCalendarSearchDate(occurrence.occurrenceDate, todayIso)}${
        occurrence.occurrenceDate === todayIso ? " · Today" : ""
      }`
    : null;

  return (
    <li className="calendar-agenda-item">
      <button
        className={
          showDate
            ? "calendar-agenda-row calendar-search-row calendar-search-row--relevance"
            : "calendar-agenda-row calendar-search-row"
        }
        data-keyboard-item-key={occurrence.occurrenceKey}
        onClick={() => onSelectMatch(match)}
        onKeyDown={onKeyDown}
        style={{ backgroundColor: match.colorCssVar }}
        tabIndex={0}
        type="button"
      >
        <span className="calendar-agenda-time calendar-search-when">
          {dateText ? (
            <span className="calendar-search-when-date">{dateText}</span>
          ) : null}
          <span>{formatMatchTime(match)}</span>
        </span>
        <span className="calendar-agenda-main">
          <strong>
            <SearchHighlightedText segments={row.titleSegments} />
          </strong>
          {row.location.length > 0 ? (
            <span className="calendar-agenda-sub">
              <SearchHighlightedText segments={row.locationSegments} />
            </span>
          ) : null}
          {row.notesSnippet ? (
            <span className="calendar-search-snippet">
              <SearchHighlightedText segments={row.notesSnippet} />
            </span>
          ) : null}
        </span>
        <span className="calendar-agenda-badge">{badge}</span>
      </button>
    </li>
  );
}

function CalendarSearchDateGroupsList(params: {
  readonly dateGroups: ReadonlyArray<CalendarSearchDateGroup>;
  readonly onRowKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
  readonly onSelectMatch: (match: ResolvedCalendarSearchMatch) => void;
  readonly sourcesByLocalId: ReadonlyMap<string, CalendarSourceRow>;
  readonly todayIso: string;
}) {
  const {
    dateGroups,
    onRowKeyDown,
    onSelectMatch,
    sourcesByLocalId,
    todayIso,
  } = params;
  return (
    <div className="calendar-agenda-days">
      {dateGroups.map((group) => (
        <section
          key={group.dateIso}
          className={
            group.isPast
              ? "calendar-agenda-day calendar-search-day--past"
              : "calendar-agenda-day"
          }
          data-search-date={group.dateIso}
        >
          <h3
            className={
              group.isToday
                ? "calendar-agenda-day-heading calendar-agenda-day-heading--today"
                : "calendar-agenda-day-heading"
            }
          >
            {formatCalendarSearchDate(group.dateIso, todayIso)}
            {group.isToday ? " · Today" : ""}
          </h3>
          <ul className="calendar-agenda-list">
            {group.matches.map((match) => (
              <CalendarSearchResultRowButton
                key={match.occurrence.occurrenceKey}
                match={match}
                onKeyDown={onRowKeyDown}
                onSelectMatch={onSelectMatch}
                showDate={false}
                sourcesByLocalId={sourcesByLocalId}
                todayIso={todayIso}
              />
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

function CalendarSearchResultsBody(params: {
  readonly dateGroups: ReadonlyArray<CalendarSearchDateGroup>;
  readonly isErrorWithoutResults: boolean;
  readonly isInitialLoad: boolean;
  readonly onRowKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
  readonly onSelectMatch: (match: ResolvedCalendarSearchMatch) => void;
  readonly resolvedMatches: ReadonlyArray<ResolvedCalendarSearchMatch>;
  readonly sortMode: CalendarSearchSortMode;
  readonly sourcesByLocalId: ReadonlyMap<string, CalendarSourceRow>;
  readonly todayIso: string;
}) {
  const {
    dateGroups,
    isErrorWithoutResults,
    isInitialLoad,
    onRowKeyDown,
    onSelectMatch,
    resolvedMatches,
    sortMode,
    sourcesByLocalId,
    todayIso,
  } = params;

  if (isInitialLoad) {
    return (
      <p className="calendar-agenda-empty">{CALENDAR_LABELS.searchSearching}</p>
    );
  }
  if (isErrorWithoutResults) {
    return null;
  }
  if (resolvedMatches.length === 0) {
    return (
      <p className="calendar-agenda-empty">{CALENDAR_LABELS.searchEmptyHint}</p>
    );
  }
  if (sortMode === "date") {
    return (
      <CalendarSearchDateGroupsList
        dateGroups={dateGroups}
        onRowKeyDown={onRowKeyDown}
        onSelectMatch={onSelectMatch}
        sourcesByLocalId={sourcesByLocalId}
        todayIso={todayIso}
      />
    );
  }
  return (
    <ul className="calendar-agenda-list">
      {resolvedMatches.map((match) => (
        <CalendarSearchResultRowButton
          key={match.occurrence.occurrenceKey}
          match={match}
          onKeyDown={onRowKeyDown}
          onSelectMatch={onSelectMatch}
          showDate
          sourcesByLocalId={sourcesByLocalId}
          todayIso={todayIso}
        />
      ))}
    </ul>
  );
}

export function CalendarSearchResultsView(params: {
  readonly dateGroups: ReadonlyArray<CalendarSearchDateGroup>;
  readonly displayed: DisplayedCalendarSearchResults;
  readonly effectiveQuery: string;
  readonly onFocusSearch: () => boolean;
  readonly onSelectMatch: (match: ResolvedCalendarSearchMatch) => void;
  readonly onSetSortMode: (mode: CalendarSearchSortMode) => void;
  readonly query: string;
  readonly resolvedMatches: ReadonlyArray<ResolvedCalendarSearchMatch>;
  readonly resultsContainerRef: RefObject<HTMLElement | null>;
  readonly searchState: CalendarSearchState;
  readonly sortMode: CalendarSearchSortMode;
  readonly sourcesByLocalId: ReadonlyMap<string, CalendarSourceRow>;
  readonly todayIso: string;
}) {
  const {
    dateGroups,
    displayed,
    effectiveQuery,
    onFocusSearch,
    onSelectMatch,
    onSetSortMode,
    query,
    resolvedMatches,
    resultsContainerRef,
    searchState,
    sortMode,
    sourcesByLocalId,
    todayIso,
  } = params;
  const trimmedQuery = query.trim();
  const isPendingDebounce = trimmedQuery !== effectiveQuery.trim();
  const isSettledCurrentQuery =
    displayed.displayedTotalCount !== null &&
    displayed.settledQuery === trimmedQuery;
  const isInitialLoad =
    resolvedMatches.length === 0 &&
    !isSettledCurrentQuery &&
    (searchState.status === "searching" || isPendingDebounce);
  const isErrorWithoutResults =
    resolvedMatches.length === 0 && searchState.status === "error";
  const handleRowKeyDown = useSearchResultRowKeyDown(
    resultsContainerRef,
    onFocusSearch,
  );
  const summary = formatSummaryLabel({
    displayed,
    isPendingDebounce,
    isSettledCurrentQuery,
    searchState,
  });

  return (
    <section
      aria-label={CALENDAR_LABELS.searchResultsRegion}
      className="calendar-search-results"
      ref={resultsContainerRef}
    >
      <div className="calendar-search-header">
        <span className="calendar-search-summary" role="status">
          {summary}
        </span>
        <fieldset
          aria-label={CALENDAR_LABELS.searchSortLabel}
          className="calendar-segmented"
        >
          <button
            aria-pressed={sortMode === "date"}
            className={
              sortMode === "date"
                ? "calendar-segmented-btn calendar-segmented-btn--active"
                : "calendar-segmented-btn"
            }
            onClick={() => onSetSortMode("date")}
            type="button"
          >
            {CALENDAR_LABELS.searchSortDate}
          </button>
          <button
            aria-pressed={sortMode === "relevance"}
            className={
              sortMode === "relevance"
                ? "calendar-segmented-btn calendar-segmented-btn--active"
                : "calendar-segmented-btn"
            }
            onClick={() => onSetSortMode("relevance")}
            type="button"
          >
            {CALENDAR_LABELS.searchSortRelevance}
          </button>
        </fieldset>
      </div>

      {searchState.status === "error" ? (
        <MiniAppStatus as="span" tone="error">
          {searchState.message}
        </MiniAppStatus>
      ) : null}

      <div className="calendar-search-body">
        <CalendarSearchResultsBody
          dateGroups={dateGroups}
          isErrorWithoutResults={isErrorWithoutResults}
          isInitialLoad={isInitialLoad}
          onRowKeyDown={handleRowKeyDown}
          onSelectMatch={onSelectMatch}
          resolvedMatches={resolvedMatches}
          sortMode={sortMode}
          sourcesByLocalId={sourcesByLocalId}
          todayIso={todayIso}
        />
      </div>
    </section>
  );
}
