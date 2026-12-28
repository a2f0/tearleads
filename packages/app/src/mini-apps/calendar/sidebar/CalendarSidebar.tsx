import {
  resolveCalendarColorCssVar,
  resolveCalendarItemColorCssVar,
} from "@tearleads/app-domain/document-types/calendar/calendarColors";
import type { CalendarSourceRow } from "@tearleads/client-sdk";
import { useId } from "react";
import {
  PencilSimpleIcon,
  PlusIcon,
  UploadSimpleIcon,
} from "../../../components/icons/themedIcons";
import {
  MiniAppButton,
  MiniAppCheckbox,
  MiniAppSidebar,
} from "../../../components/mini-app/MiniAppLayout";
import type { CalendarDateContextMenuHandler } from "../context-menu/CalendarContextMenu";
import { CALENDAR_CATEGORY_LABELS, CALENDAR_LABELS } from "../labels";
import type {
  CalendarDisplayPreferences,
  CalendarOverlayCategory,
  CalendarWeekStart,
} from "../model/calendarPreferences";
import { CalendarMiniMonth } from "./CalendarMiniMonth";

const OVERLAY_CATEGORIES: ReadonlyArray<CalendarOverlayCategory> = [
  "expiration",
  "birthday",
  "todo_due",
];

function CalendarSourceList(params: {
  readonly emptyLabel?: string | undefined;
  readonly heading: string;
  readonly hiddenCalendarSet: ReadonlySet<string>;
  readonly onCreateCalendar?: (() => void) | undefined;
  readonly onEditCalendar: (source: CalendarSourceRow) => void;
  readonly onImportIcs?: (() => void) | undefined;
  readonly onToggleCalendar: (localId: string) => void;
  readonly sources: ReadonlyArray<CalendarSourceRow>;
}) {
  const {
    emptyLabel,
    heading,
    hiddenCalendarSet,
    onCreateCalendar,
    onEditCalendar,
    onImportIcs,
    onToggleCalendar,
    sources,
  } = params;
  const idPrefix = useId();
  return (
    <section className="calendar-sidebar-section">
      <div className="calendar-sidebar-section-header">
        <span className="calendar-sidebar-heading">{heading}</span>
        {onCreateCalendar || onImportIcs ? (
          <div className="calendar-sidebar-section-actions">
            {onImportIcs ? (
              <MiniAppButton
                aria-label={CALENDAR_LABELS.importIcsAction}
                onClick={onImportIcs}
                type="button"
                variant="ghost"
                withIcon
              >
                <UploadSimpleIcon aria-hidden size={14} />
                {CALENDAR_LABELS.importIcsShortAction}
              </MiniAppButton>
            ) : null}
            {onCreateCalendar ? (
              <MiniAppButton
                aria-label={CALENDAR_LABELS.createCalendarAction}
                onClick={onCreateCalendar}
                type="button"
                variant="ghost"
                withIcon
              >
                <PlusIcon aria-hidden size={14} />
                New
              </MiniAppButton>
            ) : null}
          </div>
        ) : null}
      </div>
      {sources.length === 0 && emptyLabel ? (
        <p className="calendar-sidebar-empty">{emptyLabel}</p>
      ) : (
        <ul className="calendar-sidebar-list">
          {sources.map((source) => {
            const visible = !hiddenCalendarSet.has(source.localId);
            const dotColor = resolveCalendarColorCssVar(source.color);
            const inputId = `${idPrefix}-${source.localId}`;
            return (
              <li key={source.localId} className="calendar-sidebar-item">
                <div className="calendar-sidebar-toggle">
                  <MiniAppCheckbox
                    id={inputId}
                    checked={visible}
                    onChange={() => onToggleCalendar(source.localId)}
                  />
                  <span
                    aria-hidden="true"
                    className="calendar-sidebar-dot"
                    style={{ backgroundColor: dotColor }}
                  />
                  <label
                    className="calendar-sidebar-item-label"
                    htmlFor={inputId}
                  >
                    {source.title}
                  </label>
                </div>
                {source.canWrite ? (
                  <MiniAppButton
                    aria-label={`Edit ${source.title}`}
                    className="icon-button"
                    onClick={() => onEditCalendar(source)}
                    type="button"
                    variant="ghost"
                  >
                    <PencilSimpleIcon aria-hidden size={18} />
                  </MiniAppButton>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function CalendarVaultOverlaysSection(params: {
  readonly overlays: CalendarDisplayPreferences["overlays"];
  readonly onToggleOverlay: (category: CalendarOverlayCategory) => void;
}) {
  const { overlays, onToggleOverlay } = params;
  const idPrefix = useId();
  return (
    <section className="calendar-sidebar-section">
      <div className="calendar-sidebar-section-header">
        <span className="calendar-sidebar-heading">
          {CALENDAR_LABELS.vaultHeading}
        </span>
      </div>
      <ul className="calendar-sidebar-list">
        {OVERLAY_CATEGORIES.map((category) => {
          const inputId = `${idPrefix}-${category}`;
          return (
            <li key={category} className="calendar-sidebar-item">
              <div className="calendar-sidebar-toggle">
                <MiniAppCheckbox
                  id={inputId}
                  checked={overlays[category]}
                  onChange={() => onToggleOverlay(category)}
                />
                <span
                  aria-hidden="true"
                  className="calendar-sidebar-dot"
                  style={{
                    backgroundColor: resolveCalendarItemColorCssVar({
                      calendarColor: null,
                      category,
                    }),
                  }}
                />
                <label
                  className="calendar-sidebar-item-label"
                  htmlFor={inputId}
                >
                  {CALENDAR_CATEGORY_LABELS[category]}
                </label>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export function CalendarSidebar(params: {
  readonly anchorDate: string;
  readonly canCreateCalendar: boolean;
  readonly canImportIcs: boolean;
  readonly hiddenCalendarSet: ReadonlySet<string>;
  readonly myCalendars: ReadonlyArray<CalendarSourceRow>;
  readonly onCreateCalendar: () => void;
  readonly onDateContextMenu: CalendarDateContextMenuHandler;
  readonly onEditCalendar: (source: CalendarSourceRow) => void;
  readonly onImportIcs: () => void;
  readonly onSelectDate: (dateIso: string) => void;
  readonly onSetWeekStartsOn: (weekStartsOn: CalendarWeekStart) => void;
  readonly onToggleCalendar: (localId: string) => void;
  readonly onToggleOverlay: (category: CalendarOverlayCategory) => void;
  readonly overlays: CalendarDisplayPreferences["overlays"];
  readonly sharedCalendars: ReadonlyArray<CalendarSourceRow>;
  readonly todayIso: string;
  readonly weekStartsOn: CalendarWeekStart;
}) {
  const {
    anchorDate,
    canCreateCalendar,
    canImportIcs,
    hiddenCalendarSet,
    myCalendars,
    onCreateCalendar,
    onDateContextMenu,
    onEditCalendar,
    onImportIcs,
    onSelectDate,
    onSetWeekStartsOn,
    onToggleCalendar,
    onToggleOverlay,
    overlays,
    sharedCalendars,
    todayIso,
    weekStartsOn,
  } = params;

  return (
    <MiniAppSidebar className="calendar-sidebar">
      <CalendarMiniMonth
        anchorDate={anchorDate}
        onDateContextMenu={onDateContextMenu}
        onSelectDate={onSelectDate}
        todayIso={todayIso}
        weekStartsOn={weekStartsOn}
      />
      <CalendarSourceList
        emptyLabel={CALENDAR_LABELS.emptyCalendarsHint}
        heading={CALENDAR_LABELS.myCalendarsHeading}
        hiddenCalendarSet={hiddenCalendarSet}
        onCreateCalendar={canCreateCalendar ? onCreateCalendar : undefined}
        onEditCalendar={onEditCalendar}
        onImportIcs={canImportIcs ? onImportIcs : undefined}
        onToggleCalendar={onToggleCalendar}
        sources={myCalendars}
      />
      {sharedCalendars.length > 0 ? (
        <CalendarSourceList
          heading={CALENDAR_LABELS.sharedCalendarsHeading}
          hiddenCalendarSet={hiddenCalendarSet}
          onEditCalendar={onEditCalendar}
          onToggleCalendar={onToggleCalendar}
          sources={sharedCalendars}
        />
      ) : null}
      <CalendarVaultOverlaysSection
        onToggleOverlay={onToggleOverlay}
        overlays={overlays}
      />
      <div className="calendar-sidebar-week-start">
        <span className="calendar-sidebar-heading">Week starts</span>
        <fieldset aria-label="Week start" className="calendar-segmented">
          <button
            aria-pressed={weekStartsOn === 0}
            className={
              weekStartsOn === 0
                ? "calendar-segmented-btn calendar-segmented-btn--active"
                : "calendar-segmented-btn"
            }
            onClick={() => onSetWeekStartsOn(0)}
            type="button"
          >
            {CALENDAR_LABELS.weekStartSunday}
          </button>
          <button
            aria-pressed={weekStartsOn === 1}
            className={
              weekStartsOn === 1
                ? "calendar-segmented-btn calendar-segmented-btn--active"
                : "calendar-segmented-btn"
            }
            onClick={() => onSetWeekStartsOn(1)}
            type="button"
          >
            {CALENDAR_LABELS.weekStartMonday}
          </button>
        </fieldset>
      </div>
    </MiniAppSidebar>
  );
}
