import { CALENDAR_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/calendar/calendarDocumentDefinition";
import {
  type CalendarEventDraft,
  createEmptyCalendarEventDraft,
} from "@tearleads/app-domain/document-types/calendar/calendarEventFields";
import type { CalendarSourceRow } from "@tearleads/client-sdk";
import {
  type Dispatch,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
} from "react";
import {
  MiniAppModalBackdrop,
  MiniAppModalPanel,
  useModalEscapeAndFocusRestore,
} from "../../../components/mini-app/MiniAppLayout";
import { CalendarEventForm } from "../../../document-types/calendar/CalendarEventForm";
import { useCalendarDocument } from "../../../document-types/calendar/useCalendarDocument";
import { DocumentsProvider } from "../../../stores/documents/DocumentsProvider";
import { CALENDAR_LABELS } from "../labels";
import type {
  CalendarModalEvent,
  CalendarModalState,
  CalendarWritableModalPhase,
} from "../model/calendarModalMachine";
import { CalendarEditEventModal } from "./CalendarEditEventModal";
import {
  type CalendarEventWriter,
  CalendarTargetSelect,
  useSelectedCalendarWriter,
} from "./CalendarEventTargetSelect";
import { CalendarItemDetailModal } from "./CalendarItemDetailModal";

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
  const {
    activeWriter,
    handleWriterChange,
    missingSelectedTarget,
    setSelectedId,
    target,
  } = useSelectedCalendarWriter(writableCalendars, hiddenCalendarSet);
  const handleClose = useCallback(
    () => dispatchModal({ type: "close" }),
    [dispatchModal],
  );
  useModalEscapeAndFocusRestore(handleClose, panelRef);
  const initialDraft = useMemo(
    () => buildCreateInitialDraft(dateIso, startTime),
    [dateIso, startTime],
  );
  const picker = (
    <CalendarTargetSelect
      disabled={phase.status === "saving" || writableCalendars.length === 0}
      missingSelectedTarget={missingSelectedTarget}
      onChange={setSelectedId}
      value={target?.localId ?? ""}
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
          {target ? (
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
          ) : null}
          <CalendarEventForm
            disabled={!target || !activeWriter?.ready || !activeWriter.canWrite}
            headerSlot={picker}
            initialDraft={initialDraft}
            onCancel={handleClose}
            onSubmit={async (draft) => {
              if (!target || !activeWriter?.ready || !activeWriter.canWrite)
                return false;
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
  const handleClose = useCallback(
    () => dispatchModal({ type: "close" }),
    [dispatchModal],
  );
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
        occurrenceDate={modal.occurrenceDate}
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
        onClose={handleClose}
        onOpenInExplorer={onOpenInExplorer}
        source={modal.source}
      />
    );
  }
  return null;
}
