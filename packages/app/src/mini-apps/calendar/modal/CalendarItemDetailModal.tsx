import { resolveCalendarItemColorCssVar } from "@tearleads/app-domain/document-types/calendar/calendarColors";
import { calendarRepeatLabel } from "@tearleads/app-domain/document-types/calendar/calendarEventFields";
import type { CalendarItemRow, CalendarSourceRow } from "@tearleads/client-sdk";
import { useId, useRef } from "react";
import { ArrowSquareOutIcon } from "../../../components/icons/themedIcons";
import {
  MiniAppActions,
  MiniAppButton,
  MiniAppModalBackdrop,
  MiniAppModalPanel,
  useModalEscapeAndFocusRestore,
} from "../../../components/mini-app/MiniAppLayout";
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

export function CalendarItemDetailModal(params: {
  readonly item: CalendarItemRow;
  readonly occurrenceDate: string;
  readonly onClose: () => void;
  readonly onOpenInExplorer: (containerId: string, localId: string) => void;
  readonly source: CalendarSourceRow | null;
}) {
  const { item, occurrenceDate, onClose, onOpenInExplorer, source } = params;
  const titleId = useId();
  const closeRef = useRef<HTMLButtonElement>(null);
  useModalEscapeAndFocusRestore(onClose, closeRef);

  const accent = resolveCalendarItemColorCssVar({
    calendarColor: source?.color ?? item.calendarColor,
    category: item.category,
  });
  const repeatText = calendarRepeatLabel(item.repeat, item.repeatInterval);
  const schedule = formatItemSchedule(item, occurrenceDate);

  return (
    <MiniAppModalBackdrop role="presentation">
      <MiniAppModalPanel
        aria-labelledby={titleId}
        aria-modal="true"
        role="dialog"
      >
        <div className="calendar-modal-body">
          <div className="calendar-modal-badge-row">
            <span
              aria-hidden="true"
              className="calendar-sidebar-dot"
              style={{ backgroundColor: accent }}
            />
            <span className="calendar-modal-badge">
              {CALENDAR_CATEGORY_BADGES[item.category]}
            </span>
          </div>
          <h2 id={titleId}>{item.title}</h2>
          <dl className="calendar-detail-list">
            <div>
              <dt>Date</dt>
              <dd>
                {schedule}
                {repeatText ? ` · ${repeatText}` : ""}
              </dd>
            </div>
            <div>
              <dt>Source</dt>
              <dd>{source?.title ?? item.documentTitle}</dd>
            </div>
            {item.location ? (
              <div>
                <dt>Location</dt>
                <dd>{item.location}</dd>
              </div>
            ) : null}
            {item.notes ? (
              <div>
                <dt>Notes</dt>
                <dd className="calendar-detail-notes">{item.notes}</dd>
              </div>
            ) : null}
          </dl>
          <MiniAppActions>
            <MiniAppButton onClick={onClose} ref={closeRef} type="button">
              Close
            </MiniAppButton>
            {item.containerId ? (
              <MiniAppButton
                onClick={() => {
                  onClose();
                  onOpenInExplorer(item.containerId, item.localId);
                }}
                type="button"
                withIcon
              >
                <ArrowSquareOutIcon aria-hidden size={14} />
                {CALENDAR_LABELS.openInExplorer}
              </MiniAppButton>
            ) : null}
          </MiniAppActions>
        </div>
      </MiniAppModalPanel>
    </MiniAppModalBackdrop>
  );
}
