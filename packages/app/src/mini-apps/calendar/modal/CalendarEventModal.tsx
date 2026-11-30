import type { CalendarItemRow, CalendarSourceRow } from "@tearleads/client-sdk";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { ArrowSquareOutIcon } from "../../../components/icons/themedIcons";
import {
  MiniAppActions,
  MiniAppButton,
  MiniAppModalBackdrop,
  MiniAppModalPanel,
  MiniAppSelect,
  useModalEscapeAndFocusRestore,
} from "../../../components/mini-app/MiniAppLayout";
import { CalendarDeleteDialog } from "../../../document-types/calendar/CalendarDocumentParts";
import { CalendarEventForm } from "../../../document-types/calendar/CalendarEventForm";
import { resolveCalendarItemColorCssVar } from "../../../document-types/calendar/calendarColors";
import { CALENDAR_DOCUMENT_KIND } from "../../../document-types/calendar/calendarDocumentDefinition";
import {
  type CalendarEventDraft,
  calendarRepeatLabel,
  createEmptyCalendarEventDraft,
} from "../../../document-types/calendar/calendarEventFields";
import { useCalendarDocument } from "../../../document-types/calendar/useCalendarDocument";
import { DocumentsProvider } from "../../../stores/documents/DocumentsProvider";
import { CALENDAR_CATEGORY_BADGES, CALENDAR_LABELS } from "../labels";
import type { CalendarModalState } from "../model/calendarModalMachine";

function buildCreateInitialDraft(
  dateIso: string,
  startTime: string | null,
): CalendarEventDraft {
  const base = createEmptyCalendarEventDraft(dateIso);
  if (!startTime) return base;
  const hour = Number(startTime.slice(0, 2));
  const endHour = Math.min(23, Number.isInteger(hour) ? hour + 1 : 10);
  return {
    ...base,
    allDay: false,
    endTime: `${String(endHour).padStart(2, "0")}:00`,
    startTime,
  };
}

function CreateEventFormInsideProvider(params: {
  readonly busyRef: React.RefObject<boolean>;
  readonly calendarPicker: React.ReactNode;
  readonly dateIso: string;
  readonly onCancel: () => void;
  readonly onCreated: () => void;
  readonly startTime: string | null;
}) {
  const { busyRef, calendarPicker, dateIso, onCancel, onCreated, startTime } =
    params;
  const calendar = useCalendarDocument();
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const initialDraft = useMemo(
    () => buildCreateInitialDraft(dateIso, startTime),
    [dateIso, startTime],
  );

  return (
    <CalendarEventForm
      disabled={!calendar.ready || !calendar.canWrite}
      headerSlot={calendarPicker}
      initialDraft={initialDraft}
      onCancel={onCancel}
      onSubmit={async (draft) => {
        busyRef.current = true;
        try {
          const saved = await calendar.addEvent(draft);
          if (saved && mountedRef.current) onCreated();
          return saved;
        } finally {
          busyRef.current = false;
        }
      }}
      submitLabel="Add Event"
    />
  );
}

function CalendarCreateEventModal(params: {
  readonly dateIso: string;
  readonly initialCalendarLocalId: string | null;
  readonly onClose: () => void;
  readonly startTime: string | null;
  readonly writableCalendars: ReadonlyArray<CalendarSourceRow>;
}) {
  const {
    dateIso,
    initialCalendarLocalId,
    onClose,
    startTime,
    writableCalendars,
  } = params;
  const titleId = useId();
  const selectId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const busyRef = useRef(false);
  const [selectedId, setSelectedId] = useState<string>(
    () =>
      (initialCalendarLocalId &&
        writableCalendars.find((c) => c.localId === initialCalendarLocalId)
          ?.localId) ??
      writableCalendars[0]?.localId ??
      "",
  );
  useModalEscapeAndFocusRestore(() => {
    if (!busyRef.current) onClose();
  }, panelRef);

  const target =
    writableCalendars.find((item) => item.localId === selectedId) ??
    writableCalendars[0];
  if (!target) return null;

  const picker = (
    <label className="calendar-event-form-field" htmlFor={selectId}>
      <span>Calendar</span>
      <MiniAppSelect
        id={selectId}
        onChange={(event) => setSelectedId(event.target.value)}
        value={target.localId}
      >
        {writableCalendars.map((calendar) => (
          <option key={calendar.localId} value={calendar.localId}>
            {calendar.title}
          </option>
        ))}
      </MiniAppSelect>
    </label>
  );

  return (
    <MiniAppModalBackdrop role="presentation">
      <MiniAppModalPanel
        aria-labelledby={titleId}
        aria-modal="true"
        role="dialog"
      >
        <div className="calendar-modal-body" ref={panelRef} tabIndex={-1}>
          <h2 id={titleId}>{CALENDAR_LABELS.createEventAction}</h2>
          <DocumentsProvider
            key={target.localId}
            containerId={target.containerId}
            {...(target.documentId === null
              ? {}
              : { documentId: target.documentId })}
            initialDocumentKind={CALENDAR_DOCUMENT_KIND}
            localId={target.localId}
          >
            <CreateEventFormInsideProvider
              busyRef={busyRef}
              calendarPicker={picker}
              dateIso={dateIso}
              onCancel={onClose}
              onCreated={onClose}
              startTime={startTime}
            />
          </DocumentsProvider>
        </div>
      </MiniAppModalPanel>
    </MiniAppModalBackdrop>
  );
}

function EditEventFormInsideProvider(params: {
  readonly busyRef: React.RefObject<boolean>;
  readonly onClose: () => void;
  readonly rowId: string;
}) {
  const { busyRef, onClose, rowId } = params;
  const calendar = useCalendarDocument();
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const event = calendar.events.find((entry) => entry.id === rowId);

  if (!calendar.ready) {
    return <p className="calendar-modal-loading">Loading event…</p>;
  }
  if (!event) {
    return (
      <div className="calendar-modal-body">
        <p>This event is no longer in the calendar.</p>
        <MiniAppActions>
          <MiniAppButton onClick={onClose} type="button">
            Close
          </MiniAppButton>
        </MiniAppActions>
      </div>
    );
  }

  return (
    <>
      <CalendarEventForm
        disabled={!calendar.canWrite}
        initialDraft={event}
        onCancel={onClose}
        onDelete={
          calendar.canWrite ? () => setConfirmingDelete(true) : undefined
        }
        onSubmit={async (draft, baseline) => {
          busyRef.current = true;
          try {
            const saved = await calendar.updateEvent(event.id, baseline, draft);
            if (saved && mountedRef.current) onClose();
            return saved;
          } finally {
            busyRef.current = false;
          }
        }}
        submitLabel="Save Event"
      />
      {confirmingDelete ? (
        <CalendarDeleteDialog
          eventTitle={event.title}
          onCancel={() => setConfirmingDelete(false)}
          onConfirm={async () => {
            busyRef.current = true;
            try {
              const removed = await calendar.removeEvent(event.id);
              if (removed && mountedRef.current) onClose();
              return removed;
            } finally {
              busyRef.current = false;
            }
          }}
        />
      ) : null}
    </>
  );
}

function CalendarEditEventModal(params: {
  readonly item: CalendarItemRow;
  readonly onClose: () => void;
  readonly onOpenInExplorer: (containerId: string, localId: string) => void;
  readonly source: CalendarSourceRow;
}) {
  const { item, onClose, onOpenInExplorer, source } = params;
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const busyRef = useRef(false);
  useModalEscapeAndFocusRestore(() => {
    if (!busyRef.current) onClose();
  }, panelRef);

  if (!item.rowId) return null;

  return (
    <MiniAppModalBackdrop role="presentation">
      <MiniAppModalPanel
        aria-labelledby={titleId}
        aria-modal="true"
        role="dialog"
      >
        <div className="calendar-modal-body" ref={panelRef} tabIndex={-1}>
          <div className="calendar-modal-header">
            <h2 id={titleId}>Edit Event</h2>
            <MiniAppButton
              onClick={() => {
                onClose();
                onOpenInExplorer(source.containerId, source.localId);
              }}
              type="button"
              variant="ghost"
              withIcon
            >
              <ArrowSquareOutIcon aria-hidden size={14} />
              {CALENDAR_LABELS.openInExplorer}
            </MiniAppButton>
          </div>
          <p className="calendar-modal-subtitle">
            {source.title}
            {item.repeat !== "" ? " · Editing recurring series" : ""}
          </p>
          <DocumentsProvider
            key={source.localId}
            containerId={source.containerId}
            {...(source.documentId === null
              ? {}
              : { documentId: source.documentId })}
            initialDocumentKind={CALENDAR_DOCUMENT_KIND}
            localId={source.localId}
          >
            <EditEventFormInsideProvider
              busyRef={busyRef}
              onClose={onClose}
              rowId={item.rowId}
            />
          </DocumentsProvider>
        </div>
      </MiniAppModalPanel>
    </MiniAppModalBackdrop>
  );
}

function CalendarItemDetailModal(params: {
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
  const schedule = item.allDay
    ? `${occurrenceDate} · ${CALENDAR_LABELS.allDay}`
    : item.endTime
      ? `${occurrenceDate} · ${item.startTime ?? ""}–${item.endTime}`
      : `${occurrenceDate}${item.startTime ? ` · ${item.startTime}` : ""}`;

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
          </MiniAppActions>
        </div>
      </MiniAppModalPanel>
    </MiniAppModalBackdrop>
  );
}

export function CalendarEventModalHost(params: {
  readonly modal: CalendarModalState;
  readonly onClose: () => void;
  readonly onOpenInExplorer: (containerId: string, localId: string) => void;
  readonly writableCalendars: ReadonlyArray<CalendarSourceRow>;
}) {
  const { modal, onClose, onOpenInExplorer, writableCalendars } = params;
  if (modal.status === "creating-event") {
    return (
      <CalendarCreateEventModal
        dateIso={modal.dateIso}
        initialCalendarLocalId={modal.calendarLocalId}
        onClose={onClose}
        startTime={modal.startTime}
        writableCalendars={writableCalendars}
      />
    );
  }
  if (modal.status === "editing-event") {
    return (
      <CalendarEditEventModal
        item={modal.item}
        onClose={onClose}
        onOpenInExplorer={onOpenInExplorer}
        source={modal.source}
      />
    );
  }
  if (modal.status === "viewing-item") {
    return (
      <CalendarItemDetailModal
        item={modal.item}
        occurrenceDate={modal.occurrenceDate}
        onClose={onClose}
        onOpenInExplorer={onOpenInExplorer}
        source={modal.source}
      />
    );
  }
  return null;
}
