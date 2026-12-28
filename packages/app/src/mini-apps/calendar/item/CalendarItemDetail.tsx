import { resolveCalendarItemColorCssVar } from "@tearleads/app-domain/document-types/calendar/calendarColors";
import { calendarRepeatLabel } from "@tearleads/app-domain/document-types/calendar/calendarEventFields";
import type { CalendarItemRow, CalendarSourceRow } from "@tearleads/client-sdk";
import { useId } from "react";
import { ArrowSquareOutIcon } from "../../../components/icons/themedIcons";
import {
  MiniAppActions,
  MiniAppButton,
  MiniAppInfoSection,
} from "../../../components/mini-app/MiniAppLayout";
import {
  MiniAppKeyValueList,
  MiniAppKeyValueRow,
} from "../../../components/mini-app/MiniAppTable";
import { useFocusOnMount } from "../../../components/mini-app/useFocusOnMount";
import { CALENDAR_CATEGORY_BADGES, CALENDAR_LABELS } from "../labels";

function formatItemSchedule(
  item: CalendarItemRow,
  occurrenceDate: string,
): string {
  if (item.allDay) {
    return `${occurrenceDate} · ${CALENDAR_LABELS.allDay}`;
  }
  if (item.endTime) {
    return `${occurrenceDate} · ${item.startTime ?? ""}–${item.endTime}`;
  }
  return `${occurrenceDate}${item.startTime ? ` · ${item.startTime}` : ""}`;
}

/** Everything one occurrence of an item holds, in the calendar's place. */
export function CalendarItemDetail(params: {
  readonly focusOnOpen: boolean;
  readonly item: CalendarItemRow;
  readonly occurrenceDate: string;
  /** Absent for an item that is edited in its document, or not at all. */
  readonly onEdit: (() => void) | undefined;
  readonly onOpenInExplorer: (containerId: string, localId: string) => void;
  readonly source: CalendarSourceRow | null;
}) {
  const { focusOnOpen, item, occurrenceDate, onEdit, onOpenInExplorer } =
    params;
  const titleId = useId();
  const titleRef = useFocusOnMount<HTMLSpanElement>(focusOnOpen);
  const accent = resolveCalendarItemColorCssVar({
    calendarColor: params.source?.color ?? item.calendarColor,
    category: item.category,
  });
  const repeatText = calendarRepeatLabel(item.repeat, item.repeatInterval);
  const schedule = formatItemSchedule(item, occurrenceDate);

  return (
    <MiniAppInfoSection
      aria-labelledby={titleId}
      heading={
        <span id={titleId} ref={titleRef} tabIndex={-1}>
          {item.title}
        </span>
      }
    >
      <div className="calendar-item-badge-row">
        <span
          aria-hidden="true"
          className="calendar-sidebar-dot"
          style={{ backgroundColor: accent }}
        />
        <span className="calendar-item-badge">
          {CALENDAR_CATEGORY_BADGES[item.category]}
        </span>
      </div>
      <MiniAppKeyValueList>
        <MiniAppKeyValueRow label="Date">
          {repeatText ? `${schedule} · ${repeatText}` : schedule}
        </MiniAppKeyValueRow>
        <MiniAppKeyValueRow label="Source">
          {params.source?.title ?? item.documentTitle}
        </MiniAppKeyValueRow>
        {item.location ? (
          <MiniAppKeyValueRow label="Location">
            {item.location}
          </MiniAppKeyValueRow>
        ) : null}
        {item.notes ? (
          <MiniAppKeyValueRow label="Notes">
            <span className="calendar-item-notes">{item.notes}</span>
          </MiniAppKeyValueRow>
        ) : null}
      </MiniAppKeyValueList>
      <MiniAppActions>
        {onEdit ? (
          <MiniAppButton onClick={onEdit}>
            {CALENDAR_LABELS.editEventAction}
          </MiniAppButton>
        ) : null}
        {item.containerId ? (
          <MiniAppButton
            onClick={() => onOpenInExplorer(item.containerId, item.localId)}
            withIcon
          >
            <ArrowSquareOutIcon aria-hidden size={14} />
            {CALENDAR_LABELS.openInExplorer}
          </MiniAppButton>
        ) : null}
      </MiniAppActions>
    </MiniAppInfoSection>
  );
}
