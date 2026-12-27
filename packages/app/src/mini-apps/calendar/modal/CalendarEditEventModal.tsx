import { CALENDAR_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/calendar/calendarDocumentDefinition";
import type {
  CalendarEventDraft,
  CalendarEventRecord,
} from "@tearleads/app-domain/document-types/calendar/calendarEventFields";
import { buildSingleOccurrenceDraft } from "@tearleads/app-domain/document-types/calendar/calendarEventOverrides";
import {
  type CalendarItemRow,
  type CalendarSourceRow,
  isValidIsoCalendarDate,
} from "@tearleads/client-sdk";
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
} from "../model/calendarModalMachine";
import {
  CalendarRecurringDeleteDialog,
  CalendarRecurringScopePicker,
  type RecurringEditScope,
} from "./CalendarRecurringScopeParts";

function useEditEventMutationHandlers(params: {
  readonly calendar: ReturnType<typeof useCalendarDocument>;
  readonly dispatchModal: Dispatch<CalendarModalEvent>;
  readonly event: CalendarEventRecord;
  readonly isRecurringOverrideMode: boolean;
  readonly nextModalOpId: () => number;
  readonly occurrenceDate: string;
}) {
  const {
    calendar,
    dispatchModal,
    event,
    isRecurringOverrideMode,
    nextModalOpId,
    occurrenceDate,
  } = params;
  const pendingOverrideRowIdRef = useRef<string | null>(null);
  const removeEventRef = useRef(calendar.removeEvent);
  removeEventRef.current = calendar.removeEvent;

  const cleanupPendingOverride = useCallback(() => {
    const danglingId = pendingOverrideRowIdRef.current;
    if (danglingId !== null) {
      pendingOverrideRowIdRef.current = null;
      void removeEventRef.current(danglingId);
    }
  }, []);

  useEffect(() => cleanupPendingOverride, [cleanupPendingOverride]);

  const handleSubmit = async (
    draft: CalendarEventDraft,
    baseline: CalendarEventDraft,
  ) => {
    const opId = nextModalOpId();
    dispatchModal({ opId, type: "begin-save" });
    if (isRecurringOverrideMode) {
      const result = await calendar.overrideEventOccurrence({
        existingOverrideRowId: pendingOverrideRowIdRef.current,
        occurrenceDate,
        overrideDraft: draft,
        seriesId: event.id,
      });
      pendingOverrideRowIdRef.current = result.ok ? null : result.overrideRowId;
      dispatchModal({
        opId,
        type: result.ok ? "save-succeeded" : "save-failed",
      });
      return result.ok;
    }
    const saved = await calendar.updateEvent(event.id, baseline, draft);
    dispatchModal({ opId, type: saved ? "save-succeeded" : "save-failed" });
    return saved;
  };

  const runDelete = async (action: () => Promise<boolean>) => {
    cleanupPendingOverride();
    const opId = nextModalOpId();
    dispatchModal({ opId, type: "begin-delete" });
    const removed = await action();
    dispatchModal({
      opId,
      type: removed ? "delete-succeeded" : "delete-failed",
    });
    return removed;
  };

  return { cleanupPendingOverride, handleSubmit, runDelete };
}

function EditEventDeleteConfirm(params: {
  readonly canScopeOccurrence: boolean;
  readonly defaultScope: RecurringEditScope;
  readonly eventTitle: string;
  readonly occurrenceDate: string;
  readonly onCancel: () => void;
  readonly onDeleteOccurrence: () => Promise<boolean>;
  readonly onDeleteSeries: () => Promise<boolean>;
}) {
  if (params.canScopeOccurrence) {
    return (
      <CalendarRecurringDeleteDialog
        defaultScope={params.defaultScope}
        eventTitle={params.eventTitle}
        occurrenceDate={params.occurrenceDate}
        onCancel={params.onCancel}
        onDeleteOccurrence={params.onDeleteOccurrence}
        onDeleteSeries={params.onDeleteSeries}
      />
    );
  }
  return (
    <CalendarDeleteDialog
      eventTitle={params.eventTitle}
      onCancel={params.onCancel}
      onConfirm={params.onDeleteSeries}
    />
  );
}

function LoadedEditEventForm(params: {
  readonly calendar: ReturnType<typeof useCalendarDocument>;
  readonly dispatchModal: Dispatch<CalendarModalEvent>;
  readonly event: CalendarEventRecord;
  readonly nextModalOpId: () => number;
  readonly occurrenceDate: string;
  readonly onScopeChange: (scope: RecurringEditScope) => void;
  readonly phase: CalendarEditEventPhase;
  readonly scope: RecurringEditScope;
}) {
  const {
    calendar,
    dispatchModal,
    event,
    nextModalOpId,
    occurrenceDate,
    onScopeChange,
    phase,
    scope,
  } = params;
  const canScopeOccurrence =
    event.repeat !== "" && isValidIsoCalendarDate(occurrenceDate);
  const effectiveScope: RecurringEditScope = canScopeOccurrence
    ? scope
    : "series";
  const isRecurringOverrideMode = effectiveScope === "occurrence";
  const { cleanupPendingOverride, handleSubmit, runDelete } =
    useEditEventMutationHandlers({
      calendar,
      dispatchModal,
      event,
      isRecurringOverrideMode,
      nextModalOpId,
      occurrenceDate,
    });

  const initialDraft = useMemo(
    () =>
      isRecurringOverrideMode
        ? buildSingleOccurrenceDraft(event, occurrenceDate)
        : event,
    [event, isRecurringOverrideMode, occurrenceDate],
  );
  const showDeleteDialog =
    phase.status === "confirming-delete" || phase.status === "deleting";
  const formDisabled = !calendar.canWrite || phase.status !== "form";

  return (
    <>
      {canScopeOccurrence ? (
        <CalendarRecurringScopePicker
          disabled={formDisabled}
          occurrenceDate={occurrenceDate}
          onChange={(nextScope) => {
            if (nextScope !== effectiveScope) cleanupPendingOverride();
            onScopeChange(nextScope);
          }}
          scope={effectiveScope}
        />
      ) : null}
      <CalendarEventForm
        key={`${event.id}:${effectiveScope}:${occurrenceDate}`}
        disabled={formDisabled}
        hideRepeatFields={isRecurringOverrideMode}
        initialDraft={initialDraft}
        onCancel={() => {
          cleanupPendingOverride();
          dispatchModal({ type: "close" });
        }}
        onDelete={
          calendar.canWrite
            ? () => dispatchModal({ type: "confirm-delete" })
            : undefined
        }
        onSubmit={handleSubmit}
        submitLabel={
          isRecurringOverrideMode ? "Save This Occurrence" : "Save Event"
        }
      />
      {showDeleteDialog ? (
        <EditEventDeleteConfirm
          canScopeOccurrence={canScopeOccurrence}
          defaultScope={effectiveScope}
          eventTitle={event.title}
          occurrenceDate={occurrenceDate}
          onCancel={() => dispatchModal({ type: "cancel-delete" })}
          onDeleteOccurrence={() =>
            runDelete(() =>
              calendar.excludeEventOccurrence(event.id, occurrenceDate),
            )
          }
          onDeleteSeries={() => runDelete(() => calendar.removeEvent(event.id))}
        />
      ) : null}
    </>
  );
}

function EditEventFormInsideProvider(params: {
  readonly dispatchModal: Dispatch<CalendarModalEvent>;
  readonly nextModalOpId: () => number;
  readonly occurrenceDate: string;
  readonly phase: CalendarEditEventPhase;
  readonly rowId: string;
}) {
  const { dispatchModal, nextModalOpId, occurrenceDate, phase, rowId } = params;
  const calendar = useCalendarDocument();
  const event = calendar.events.find((entry) => entry.id === rowId);
  const [scope, setScope] = useState<RecurringEditScope>("occurrence");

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

  return (
    <LoadedEditEventForm
      calendar={calendar}
      dispatchModal={dispatchModal}
      event={event}
      nextModalOpId={nextModalOpId}
      occurrenceDate={occurrenceDate}
      onScopeChange={setScope}
      phase={phase}
      scope={scope}
    />
  );
}

export function CalendarEditEventModal(params: {
  readonly dispatchModal: Dispatch<CalendarModalEvent>;
  readonly item: CalendarItemRow;
  readonly nextModalOpId: () => number;
  readonly occurrenceDate: string;
  readonly onOpenInExplorer: (containerId: string, localId: string) => void;
  readonly phase: CalendarEditEventPhase;
  readonly source: CalendarSourceRow;
}) {
  const {
    dispatchModal,
    item,
    nextModalOpId,
    occurrenceDate,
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
            {item.repeat !== "" ? " · Recurring event" : ""}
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
              occurrenceDate={occurrenceDate}
              phase={phase}
              rowId={item.rowId}
            />
          </DocumentsProvider>
        </div>
      </MiniAppModalPanel>
    </MiniAppModalBackdrop>
  );
}
