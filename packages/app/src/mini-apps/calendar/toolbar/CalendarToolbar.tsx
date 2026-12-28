import type { RefObject } from "react";
import {
  CaretLeftIcon,
  CaretRightIcon,
  PlusIcon,
} from "../../../components/icons/themedIcons";
import {
  MiniAppButton,
  MiniAppToolbar,
} from "../../../components/mini-app/MiniAppLayout";
import { SearchQueryInput } from "../../shared/search/SearchQueryInput";
import { CALENDAR_LABELS } from "../labels";
import type {
  CalendarViewMode,
  CalendarWeekStart,
} from "../model/calendarPreferences";
import { formatCalendarHeading } from "../model/calendarViewModel";

const VIEW_OPTIONS: ReadonlyArray<{
  readonly id: CalendarViewMode;
  readonly label: string;
}> = [
  { id: "month", label: "Month" },
  { id: "week", label: "Week" },
  { id: "day", label: "Day" },
  { id: "agenda", label: "Agenda" },
];

export function CalendarToolbar(params: {
  readonly anchorDate: string;
  readonly canCreateCalendar: boolean;
  readonly hasWritableCalendar: boolean;
  readonly onChangeSearchQuery: (value: string) => void;
  readonly onCreateCalendar: () => void;
  readonly onCreateEvent: () => void;
  readonly onFocusSearchResults: () => boolean;
  readonly onNext: () => void;
  readonly onPrev: () => void;
  readonly onSelectView: (view: CalendarViewMode) => void;
  readonly onToday: () => void;
  readonly searchInputRef: RefObject<HTMLInputElement | null>;
  readonly searchQuery: string;
  readonly view: CalendarViewMode;
  readonly weekStartsOn: CalendarWeekStart;
}) {
  const {
    anchorDate,
    canCreateCalendar,
    hasWritableCalendar,
    onChangeSearchQuery,
    onCreateCalendar,
    onCreateEvent,
    onFocusSearchResults,
    onNext,
    onPrev,
    onSelectView,
    onToday,
    searchInputRef,
    searchQuery,
    view,
    weekStartsOn,
  } = params;
  const heading = formatCalendarHeading(view, anchorDate, weekStartsOn);

  return (
    <MiniAppToolbar className="calendar-toolbar">
      <div className="calendar-toolbar-nav">
        <MiniAppButton onClick={onToday} type="button">
          {CALENDAR_LABELS.todayAction}
        </MiniAppButton>
        <MiniAppButton
          aria-label={CALENDAR_LABELS.prevPeriod}
          className="icon-button"
          onClick={onPrev}
          type="button"
          variant="ghost"
        >
          <CaretLeftIcon aria-hidden size={18} />
        </MiniAppButton>
        <MiniAppButton
          aria-label={CALENDAR_LABELS.nextPeriod}
          className="icon-button"
          onClick={onNext}
          type="button"
          variant="ghost"
        >
          <CaretRightIcon aria-hidden size={18} />
        </MiniAppButton>
        <h2 className="calendar-toolbar-heading">{heading}</h2>
      </div>
      <div className="calendar-toolbar-right">
        <SearchQueryInput
          ariaLabel={CALENDAR_LABELS.searchAriaLabel}
          className="calendar-toolbar-search"
          inputRef={searchInputRef}
          onChangeQuery={onChangeSearchQuery}
          onFocusResults={onFocusSearchResults}
          placeholder={CALENDAR_LABELS.searchPlaceholder}
          query={searchQuery}
        />
        <fieldset aria-label="Calendar view" className="calendar-segmented">
          {VIEW_OPTIONS.map((option) => (
            <button
              key={option.id}
              aria-pressed={view === option.id}
              className={
                view === option.id
                  ? "calendar-segmented-btn calendar-segmented-btn--active"
                  : "calendar-segmented-btn"
              }
              onClick={() => onSelectView(option.id)}
              type="button"
            >
              {option.label}
            </button>
          ))}
        </fieldset>
        {hasWritableCalendar ? (
          <MiniAppButton onClick={onCreateEvent} type="button" withIcon>
            <PlusIcon aria-hidden size={16} />
            {CALENDAR_LABELS.createEventAction}
          </MiniAppButton>
        ) : canCreateCalendar ? (
          <MiniAppButton onClick={onCreateCalendar} type="button" withIcon>
            <PlusIcon aria-hidden size={16} />
            {CALENDAR_LABELS.createCalendarAction}
          </MiniAppButton>
        ) : null}
      </div>
    </MiniAppToolbar>
  );
}
