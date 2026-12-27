import { CALENDAR_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/calendar/calendarDocumentDefinition";
import type { CalendarEventRecord } from "@tearleads/app-domain/document-types/calendar/calendarEventFields";
import { buildSingleOccurrenceDraft } from "@tearleads/app-domain/document-types/calendar/calendarEventOverrides";
import {
  type CalendarItemRow,
  type CalendarSourceRow,
  isValidIsoCalendarDate,
} from "@tearleads/client-sdk";
import {
  type Dispatch,
  type RefObject,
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
import { useEditEventMutationHandlers } from "./useEditEventMutationHandlers";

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

function EditEventScopeBanner(params: {
  readonly canScopeOccurrence: boolean;
  readonly cleanupError: string | null;
  readonly disabled: boolean;
  readonly effectiveScope: RecurringEditScope;
  readonly occurrenceDate: string;
  readonly onChangeScope: (nextScope: RecurringEditScope) => void;
}) {
  return (
    <>
      {params.canScopeOccurrence ? (
        <CalendarRecurringScopePicker
          disabled={params.disabled}
          occurrenceDate={params.occurrenceDate}
          onChange={params.onChangeScope}
          scope={params.effectiveScope}
        />
      ) : null}
      {params.cleanupError ? (
        <p className="calendar-event-form-error" role="alert">
          {params.cleanupError}
        </p>
      ) : null}
    </>
  );
}

type GuardedExitRunner = (afterExit: () => void) => void;

interface LoadedEditEventFormProps {
  readonly calendar: ReturnType<typeof useCalendarDocument>;
  readonly dispatchModal: Dispatch<CalendarModalEvent>;
  readonly event: CalendarEventRecord;
  readonly nextModalOpId: () => number;
  readonly occurrenceDate: string;
  readonly onCleaningChange: (cleaning: boolean) => void;
  readonly onScopeChange: (scope: RecurringEditScope) => void;
  readonly phase: CalendarEditEventPhase;
  readonly requestExitRef: RefObject<GuardedExitRunner | null>;
  readonly scope: RecurringEditScope;
}

function useRegisterModalExitBridge(params: {
  readonly isCleaning: boolean;
  readonly onCleaningChange: (cleaning: boolean) => void;
  readonly requestExitRef: RefObject<GuardedExitRunner | null>;
  readonly requestGuardedAction: GuardedExitRunner;
}) {
  const { isCleaning, onCleaningChange, requestExitRef, requestGuardedAction } =
    params;
  useEffect(() => {
    onCleaningChange(isCleaning);
    return () => onCleaningChange(false);
  }, [isCleaning, onCleaningChange]);

  useEffect(() => {
    requestExitRef.current = requestGuardedAction;
    return () => {
      if (requestExitRef.current === requestGuardedAction) {
        requestExitRef.current = null;
      }
    };
  }, [requestExitRef, requestGuardedAction]);
}

function LoadedEditEventForm({
  calendar,
  dispatchModal,
  event,
  nextModalOpId,
  occurrenceDate,
  onCleaningChange,
  onScopeChange,
  phase,
  requestExitRef,
  scope,
}: LoadedEditEventFormProps) {
  const canScopeOccurrence =
    event.repeat !== "" && isValidIsoCalendarDate(occurrenceDate);
  const effectiveScope: RecurringEditScope = canScopeOccurrence
    ? scope
    : "series";
  const isRecurringOverrideMode = effectiveScope === "occurrence";
  const {
    cleanupError,
    handleSubmit,
    isCleaning,
    requestGuardedAction,
    runDelete,
  } = useEditEventMutationHandlers({
    calendar,
    dispatchModal,
    event,
    isRecurringOverrideMode,
    nextModalOpId,
    occurrenceDate,
  });

  useRegisterModalExitBridge({
    isCleaning,
    onCleaningChange,
    requestExitRef,
    requestGuardedAction,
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
  const formDisabled =
    !calendar.canWrite || phase.status !== "form" || isCleaning;

  return (
    <>
      <EditEventScopeBanner
        canScopeOccurrence={canScopeOccurrence}
        cleanupError={cleanupError}
        disabled={formDisabled}
        effectiveScope={effectiveScope}
        occurrenceDate={occurrenceDate}
        onChangeScope={(nextScope) => {
          if (nextScope === effectiveScope) return;
          requestGuardedAction(() => onScopeChange(nextScope));
        }}
      />
      <CalendarEventForm
        key={`${event.id}:${effectiveScope}:${occurrenceDate}`}
        disabled={formDisabled}
        hideRepeatFields={isRecurringOverrideMode}
        initialDraft={initialDraft}
        onCancel={() =>
          requestGuardedAction(() => dispatchModal({ type: "close" }))
        }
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
  readonly onCleaningChange: (cleaning: boolean) => void;
  readonly phase: CalendarEditEventPhase;
  readonly requestExitRef: RefObject<GuardedExitRunner | null>;
  readonly rowId: string;
}) {
  const {
    dispatchModal,
    nextModalOpId,
    occurrenceDate,
    onCleaningChange,
    phase,
    requestExitRef,
    rowId,
  } = params;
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
      onCleaningChange={onCleaningChange}
      onScopeChange={setScope}
      phase={phase}
      requestExitRef={requestExitRef}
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
  const requestExitRef = useRef<GuardedExitRunner | null>(null);
  const [isCleaning, setIsCleaning] = useState(false);
  const phaseStatusRef = useRef(phase.status);
  phaseStatusRef.current = phase.status;
  const isCleaningRef = useRef(isCleaning);
  isCleaningRef.current = isCleaning;

  const requestExit = useCallback((afterExit: () => void) => {
    if (requestExitRef.current) {
      requestExitRef.current(afterExit);
    } else {
      afterExit();
    }
  }, []);

  useModalEscapeAndFocusRestore(() => {
    if (phaseStatusRef.current === "form" && !isCleaningRef.current) {
      requestExit(() => dispatchModal({ type: "close" }));
    }
  }, panelRef);

  if (!item.rowId) return null;

  const isBusy =
    phase.status === "saving" || phase.status === "deleting" || isCleaning;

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
              onClick={() =>
                requestExit(() => {
                  dispatchModal({ type: "close" });
                  onOpenInExplorer(source.containerId, source.localId);
                })
              }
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
              onCleaningChange={setIsCleaning}
              phase={phase}
              requestExitRef={requestExitRef}
              rowId={item.rowId}
            />
          </DocumentsProvider>
        </div>
      </MiniAppModalPanel>
    </MiniAppModalBackdrop>
  );
}
