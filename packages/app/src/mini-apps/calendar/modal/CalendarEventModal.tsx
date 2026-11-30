import type { CalendarItemRow, CalendarSourceRow } from "@tearleads/client-sdk";
import {
  type Dispatch,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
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
import { CALENDAR_DOCUMENT_KIND } from "../../../document-types/calendar/calendarDocumentDefinition";
import {
  type CalendarEventDraft,
  createEmptyCalendarEventDraft,
} from "../../../document-types/calendar/calendarEventFields";
import { useCalendarDocument } from "../../../document-types/calendar/useCalendarDocument";
import { DocumentsProvider } from "../../../stores/documents/DocumentsProvider";
import { CALENDAR_LABELS } from "../labels";
import type {
  CalendarEditEventPhase,
  CalendarModalEvent,
  CalendarModalState,
  CalendarWritableModalPhase,
} from "../model/calendarModalMachine";
import { CalendarItemDetailModal } from "./CalendarItemDetailModal";

interface CalendarEventWriter {
  readonly addEvent: (draft: CalendarEventDraft) => Promise<boolean>;
  readonly canWrite: boolean;
  readonly ready: boolean;
}

function buildCreateInitialDraft(
  dateIso: string,
  startTime: string | null,
): CalendarEventDraft {
  const base = createEmptyCalendarEventDraft(dateIso);
  if (!startTime) return base;
  const hour = Number(startTime.slice(0, 2));
  const endTime =
    Number.isInteger(hour) && hour >= 23
      ? "23:59"
      : `${String(Number.isInteger(hour) ? hour + 1 : 10).padStart(2, "0")}:00`;
  return {
    ...base,
    allDay: false,
    endTime,
    startTime,
  };
}

function CalendarEventTargetBridge(params: {
  readonly localId: string;
  readonly onWriterChange: (
    localId: string,
    writer: CalendarEventWriter,
  ) => void;
}) {
  const { localId, onWriterChange } = params;
  const calendar = useCalendarDocument();
  useEffect(() => {
    onWriterChange(localId, {
      addEvent: calendar.addEvent,
      canWrite: calendar.canWrite,
      ready: calendar.ready,
    });
  }, [
    calendar.addEvent,
    calendar.canWrite,
    calendar.ready,
    localId,
    onWriterChange,
  ]);
  return null;
}

function CalendarTargetSelect(params: {
  readonly disabled: boolean;
  readonly onChange: (localId: string) => void;
  readonly value: string;
  readonly writableCalendars: ReadonlyArray<CalendarSourceRow>;
}) {
  const { disabled, onChange, value, writableCalendars } = params;
  const selectId = useId();
  return (
    <label className="calendar-event-form-field" htmlFor={selectId}>
      <span>Calendar</span>
      <MiniAppSelect
        disabled={disabled}
        id={selectId}
        onChange={(event) => onChange(event.target.value)}
        value={value}
      >
        {writableCalendars.map((calendar) => (
          <option key={calendar.localId} value={calendar.localId}>
            {calendar.title}
          </option>
        ))}
      </MiniAppSelect>
    </label>
  );
}

function useSelectedCalendarWriter(
  writableCalendars: ReadonlyArray<CalendarSourceRow>,
  initialCalendarLocalId: string | null,
) {
  const [selectedId, setSelectedId] = useState<string>(
    () =>
      (initialCalendarLocalId &&
        writableCalendars.find((c) => c.localId === initialCalendarLocalId)
          ?.localId) ??
      writableCalendars[0]?.localId ??
      "",
  );
  const [targetWriter, setTargetWriter] = useState<{
    readonly localId: string;
    readonly writer: CalendarEventWriter;
  } | null>(null);
  const handleWriterChange = useCallback(
    (localId: string, writer: CalendarEventWriter) =>
      setTargetWriter({ localId, writer }),
    [],
  );
  const target =
    writableCalendars.find((item) => item.localId === selectedId) ??
    writableCalendars[0] ??
    null;
  const activeWriter =
    target && targetWriter?.localId === target.localId
      ? targetWriter.writer
      : null;
  return { activeWriter, handleWriterChange, setSelectedId, target };
}

function CalendarCreateEventModal(params: {
  readonly dateIso: string;
  readonly dispatchModal: Dispatch<CalendarModalEvent>;
  readonly initialCalendarLocalId: string | null;
  readonly phase: CalendarWritableModalPhase;
  readonly startTime: string | null;
  readonly writableCalendars: ReadonlyArray<CalendarSourceRow>;
}) {
  const {
    dateIso,
    dispatchModal,
    initialCalendarLocalId,
    phase,
    startTime,
    writableCalendars,
  } = params;
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const { activeWriter, handleWriterChange, setSelectedId, target } =
    useSelectedCalendarWriter(writableCalendars, initialCalendarLocalId);

  useModalEscapeAndFocusRestore(
    () => dispatchModal({ type: "close" }),
    panelRef,
  );
  const initialDraft = useMemo(
    () => buildCreateInitialDraft(dateIso, startTime),
    [dateIso, startTime],
  );
  if (!target) return null;

  const picker = (
    <CalendarTargetSelect
      disabled={phase === "saving"}
      onChange={setSelectedId}
      value={target.localId}
      writableCalendars={writableCalendars}
    />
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
            <CalendarEventTargetBridge
              localId={target.localId}
              onWriterChange={handleWriterChange}
            />
          </DocumentsProvider>
          <CalendarEventForm
            disabled={!activeWriter?.ready || !activeWriter.canWrite}
            headerSlot={picker}
            initialDraft={initialDraft}
            onCancel={() => dispatchModal({ type: "close" })}
            onSubmit={async (draft) => {
              if (!activeWriter?.ready || !activeWriter.canWrite) return false;
              dispatchModal({ type: "begin-save" });
              const saved = await activeWriter.addEvent(draft);
              if (!mountedRef.current) return saved;
              dispatchModal(
                saved
                  ? { force: true, type: "close" }
                  : { type: "save-failed" },
              );
              return saved;
            }}
            submitLabel="Add Event"
          />
        </div>
      </MiniAppModalPanel>
    </MiniAppModalBackdrop>
  );
}

function EditEventFormInsideProvider(params: {
  readonly dispatchModal: Dispatch<CalendarModalEvent>;
  readonly phase: CalendarEditEventPhase;
  readonly rowId: string;
}) {
  const { dispatchModal, phase, rowId } = params;
  const calendar = useCalendarDocument();
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const event = calendar.events.find((entry) => entry.id === rowId);

  if (!calendar.ready) {
    return <p className="calendar-modal-loading">Loading event…</p>;
  }
  if (!event) {
    return (
      <div className="calendar-modal-body">
        <p>This event is no longer in the calendar.</p>
        <MiniAppActions>
          <MiniAppButton
            onClick={() => dispatchModal({ force: true, type: "close" })}
            type="button"
          >
            Close
          </MiniAppButton>
        </MiniAppActions>
      </div>
    );
  }

  const showDeleteDialog =
    phase === "confirming-delete" || phase === "deleting";

  return (
    <>
      <CalendarEventForm
        disabled={!calendar.canWrite || phase !== "form"}
        initialDraft={event}
        onCancel={() => dispatchModal({ type: "close" })}
        onDelete={
          calendar.canWrite
            ? () => dispatchModal({ type: "confirm-delete" })
            : undefined
        }
        onSubmit={async (draft, baseline) => {
          dispatchModal({ type: "begin-save" });
          const saved = await calendar.updateEvent(event.id, baseline, draft);
          if (!mountedRef.current) return saved;
          if (saved) {
            dispatchModal({ force: true, type: "close" });
          } else {
            dispatchModal({ type: "save-failed" });
          }
          return saved;
        }}
        submitLabel="Save Event"
      />
      {showDeleteDialog ? (
        <CalendarDeleteDialog
          eventTitle={event.title}
          onCancel={() => dispatchModal({ type: "cancel-delete" })}
          onConfirm={async () => {
            dispatchModal({ type: "begin-delete" });
            const removed = await calendar.removeEvent(event.id);
            if (!mountedRef.current) return removed;
            if (removed) {
              dispatchModal({ force: true, type: "close" });
            } else {
              dispatchModal({ type: "delete-failed" });
            }
            return removed;
          }}
        />
      ) : null}
    </>
  );
}

function CalendarEditEventModal(params: {
  readonly dispatchModal: Dispatch<CalendarModalEvent>;
  readonly item: CalendarItemRow;
  readonly onOpenInExplorer: (containerId: string, localId: string) => void;
  readonly phase: CalendarEditEventPhase;
  readonly source: CalendarSourceRow;
}) {
  const { dispatchModal, item, onOpenInExplorer, phase, source } = params;
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const phaseRef = useRef(phase);
  phaseRef.current = phase;

  useModalEscapeAndFocusRestore(() => {
    if (phaseRef.current === "form") {
      dispatchModal({ type: "close" });
    }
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
              disabled={phase === "saving" || phase === "deleting"}
              onClick={() => {
                dispatchModal({ type: "close" });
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
              dispatchModal={dispatchModal}
              phase={phase}
              rowId={item.rowId}
            />
          </DocumentsProvider>
        </div>
      </MiniAppModalPanel>
    </MiniAppModalBackdrop>
  );
}

export function CalendarEventModalHost(params: {
  readonly dispatchModal: Dispatch<CalendarModalEvent>;
  readonly modal: CalendarModalState;
  readonly onOpenInExplorer: (containerId: string, localId: string) => void;
  readonly writableCalendars: ReadonlyArray<CalendarSourceRow>;
}) {
  const { dispatchModal, modal, onOpenInExplorer, writableCalendars } = params;
  if (modal.status === "creating-event") {
    return (
      <CalendarCreateEventModal
        dateIso={modal.dateIso}
        dispatchModal={dispatchModal}
        initialCalendarLocalId={modal.calendarLocalId}
        phase={modal.phase}
        startTime={modal.startTime}
        writableCalendars={writableCalendars}
      />
    );
  }
  if (modal.status === "editing-event") {
    return (
      <CalendarEditEventModal
        dispatchModal={dispatchModal}
        item={modal.item}
        onOpenInExplorer={onOpenInExplorer}
        phase={modal.phase}
        source={modal.source}
      />
    );
  }
  if (modal.status === "viewing-item") {
    return (
      <CalendarItemDetailModal
        item={modal.item}
        occurrenceDate={modal.occurrenceDate}
        onClose={() => dispatchModal({ type: "close" })}
        onOpenInExplorer={onOpenInExplorer}
        source={modal.source}
      />
    );
  }
  return null;
}
