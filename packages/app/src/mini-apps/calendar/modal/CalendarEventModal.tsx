import { CALENDAR_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/calendar/calendarDocumentDefinition";
import {
  type CalendarEventDraft,
  createEmptyCalendarEventDraft,
} from "@tearleads/app-domain/document-types/calendar/calendarEventFields";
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
  hiddenCalendarSet: ReadonlySet<string>,
) {
  const [selectedId, setSelectedId] = useState<string>(
    () =>
      writableCalendars.find((c) => !hiddenCalendarSet.has(c.localId))
        ?.localId ??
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
  readonly hiddenCalendarSet: ReadonlySet<string>;
  readonly nextModalOpId: () => number;
  readonly onRevealCalendar: (localId: string) => void;
  readonly phase: CalendarWritableModalPhase;
  readonly startTime: string | null;
  readonly writableCalendars: ReadonlyArray<CalendarSourceRow>;
}) {
  const {
    dateIso,
    dispatchModal,
    hiddenCalendarSet,
    nextModalOpId,
    onRevealCalendar,
    phase,
    startTime,
    writableCalendars,
  } = params;
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const { activeWriter, handleWriterChange, setSelectedId, target } =
    useSelectedCalendarWriter(writableCalendars, hiddenCalendarSet);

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
      disabled={phase.status === "saving"}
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
              const opId = nextModalOpId();
              dispatchModal({ opId, type: "begin-save" });
              const saved = await activeWriter.addEvent(draft);
              if (saved) {
                onRevealCalendar(target.localId);
                dispatchModal({ opId, type: "save-succeeded" });
              } else {
                dispatchModal({ opId, type: "save-failed" });
              }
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
  readonly nextModalOpId: () => number;
  readonly phase: CalendarEditEventPhase;
  readonly rowId: string;
}) {
  const { dispatchModal, nextModalOpId, phase, rowId } = params;
  const calendar = useCalendarDocument();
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
            onClick={() => dispatchModal({ type: "close" })}
            type="button"
          >
            Close
          </MiniAppButton>
        </MiniAppActions>
      </div>
    );
  }

  const showDeleteDialog =
    phase.status === "confirming-delete" || phase.status === "deleting";

  return (
    <>
      <CalendarEventForm
        disabled={!calendar.canWrite || phase.status !== "form"}
        initialDraft={event}
        onCancel={() => dispatchModal({ type: "close" })}
        onDelete={
          calendar.canWrite
            ? () => dispatchModal({ type: "confirm-delete" })
            : undefined
        }
        onSubmit={async (draft, baseline) => {
          const opId = nextModalOpId();
          dispatchModal({ opId, type: "begin-save" });
          const saved = await calendar.updateEvent(event.id, baseline, draft);
          dispatchModal({
            opId,
            type: saved ? "save-succeeded" : "save-failed",
          });
          return saved;
        }}
        submitLabel="Save Event"
      />
      {showDeleteDialog ? (
        <CalendarDeleteDialog
          eventTitle={event.title}
          onCancel={() => dispatchModal({ type: "cancel-delete" })}
          onConfirm={async () => {
            const opId = nextModalOpId();
            dispatchModal({ opId, type: "begin-delete" });
            const removed = await calendar.removeEvent(event.id);
            dispatchModal({
              opId,
              type: removed ? "delete-succeeded" : "delete-failed",
            });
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
  readonly nextModalOpId: () => number;
  readonly onOpenInExplorer: (containerId: string, localId: string) => void;
  readonly phase: CalendarEditEventPhase;
  readonly source: CalendarSourceRow;
}) {
  const {
    dispatchModal,
    item,
    nextModalOpId,
    onOpenInExplorer,
    phase,
    source,
  } = params;
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const phaseStatusRef = useRef(phase.status);
  phaseStatusRef.current = phase.status;

  useModalEscapeAndFocusRestore(() => {
    if (phaseStatusRef.current === "form") {
      dispatchModal({ type: "close" });
    }
  }, panelRef);

  if (!item.rowId) return null;

  const isBusy = phase.status === "saving" || phase.status === "deleting";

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
              disabled={isBusy}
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
              nextModalOpId={nextModalOpId}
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
  readonly hiddenCalendarSet: ReadonlySet<string>;
  readonly modal: CalendarModalState;
  readonly nextModalOpId: () => number;
  readonly onOpenInExplorer: (containerId: string, localId: string) => void;
  readonly onRevealCalendar: (localId: string) => void;
  readonly writableCalendars: ReadonlyArray<CalendarSourceRow>;
}) {
  const {
    dispatchModal,
    hiddenCalendarSet,
    modal,
    nextModalOpId,
    onOpenInExplorer,
    onRevealCalendar,
    writableCalendars,
  } = params;
  if (modal.status === "creating-event") {
    return (
      <CalendarCreateEventModal
        dateIso={modal.dateIso}
        dispatchModal={dispatchModal}
        hiddenCalendarSet={hiddenCalendarSet}
        nextModalOpId={nextModalOpId}
        onRevealCalendar={onRevealCalendar}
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
        nextModalOpId={nextModalOpId}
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
