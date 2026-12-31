import { resolveCalendarColorCssVar } from "@tearleads/app-domain/document-types/calendar/calendarColors";
import { CALENDAR_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/calendar/calendarDocumentDefinition";
import {
  type CalendarEventDraft,
  type CalendarEventRecord,
  createEmptyCalendarEventDraft,
} from "@tearleads/app-domain/document-types/calendar/calendarEventFields";
import { localTodayIso } from "@tearleads/app-domain/document-types/calendar/calendarRecurrence";
import { useEffect, useMemo, useReducer, useRef } from "react";
import {
  MiniAppButton,
  MiniAppStatus,
} from "../../components/mini-app/MiniAppLayout";
import { useAppNavigationActions } from "../../navigation/AppNavigationProvider";
import { createDocumentTypeApp } from "../shared/createDocumentTypeApp";
import { useDocumentRowPlace } from "../shared/DocumentRowPlace";
import {
  StructuredDocument,
  useStructuredDocumentEditAction,
  useStructuredDocumentEditing,
} from "../shared/structured/StructuredDocument";
import { CalendarDocumentEventsSection } from "./CalendarDocumentEventsSection";
import {
  CalendarDeleteDialog,
  CalendarDocumentToolbar,
  CalendarHeaderFields,
} from "./CalendarDocumentParts";
import { CalendarEventForm } from "./CalendarEventForm";
import { CalendarEventRowDetail } from "./CalendarEventRowDetail";
import {
  initialCalendarDocumentViewState,
  transitionCalendarDocumentView,
} from "./calendarDocumentMachine";
import { useCalendarDocument } from "./useCalendarDocument";
import { useCalendarDocumentIcsTransfer } from "./useCalendarDocumentIcsTransfer";
import "./CalendarDocument.css";

function useCalendarDocumentView(
  canWrite: boolean,
  events: ReadonlyArray<CalendarEventRecord>,
) {
  const [view, dispatch] = useReducer(
    transitionCalendarDocumentView,
    canWrite,
    initialCalendarDocumentViewState,
  );
  const requestCounterRef = useRef(0);
  const nextRequestId = () => {
    requestCounterRef.current += 1;
    return requestCounterRef.current;
  };
  const eventIds = useMemo(
    () => new Set(events.map((event) => event.id)),
    [events],
  );

  useEffect(() => {
    dispatch({ canWrite, type: "write-access-changed" });
  }, [canWrite]);

  useEffect(() => {
    dispatch({ eventIds, type: "events-changed" });
  }, [eventIds]);

  return { dispatch, nextRequestId, view };
}

function CalendarCreateEventSection(params: {
  disabled: boolean;
  onCancel: () => void;
  onSubmit: (draft: CalendarEventDraft) => Promise<boolean>;
  today: string;
}) {
  const { disabled, onCancel, onSubmit, today } = params;
  return (
    <section aria-label="New event" className="calendar-doc-create-panel">
      <CalendarEventForm
        disabled={disabled}
        initialDraft={createEmptyCalendarEventDraft(today)}
        onCancel={onCancel}
        onSubmit={onSubmit}
        submitLabel="Add Event"
      />
    </section>
  );
}

function useCalendarDocumentBodyState(initialEditing: boolean | undefined) {
  const calendar = useCalendarDocument();
  const { openRow, openRowId } = useDocumentRowPlace();
  const { canWrite, events, fields, ready, rowById } = calendar;
  const icsTransfer = useCalendarDocumentIcsTransfer(calendar);
  const [isEditingMetadata, , toggleMetadataEditing] =
    useStructuredDocumentEditing(canWrite, initialEditing);
  useStructuredDocumentEditAction({
    disabled: !ready || !canWrite,
    id: "calendar-toggle-edit",
    isEditing: isEditingMetadata,
    onToggleEditing: toggleMetadataEditing,
  });
  const { dispatch, nextRequestId, view } = useCalendarDocumentView(
    canWrite,
    events,
  );
  const handleCreateSubmit = async (draft: CalendarEventDraft) => {
    if (view.status !== "creating") return false;
    const saved = await calendar.addEvent(draft);
    if (saved) dispatch({ requestId: view.requestId, type: "create-saved" });
    return saved;
  };
  const handleSaveEdit = async (
    eventId: string,
    baseline: CalendarEventDraft,
    draft: CalendarEventDraft,
  ) => {
    const requestId =
      view.status === "editing" && view.eventId === eventId
        ? view.requestId
        : 0;
    const saved = await calendar.updateEvent(eventId, baseline, draft);
    if (saved) dispatch({ eventId, requestId, type: "edit-saved" });
    return saved;
  };
  const handleConfirmDelete = async () => {
    if (view.status !== "confirming-delete") return false;
    const removed = await calendar.removeEvent(view.eventId);
    if (removed) {
      dispatch({ eventId: view.eventId, type: "delete-confirmed" });
    }
    return removed;
  };
  return {
    calendar,
    colorCssVar: resolveCalendarColorCssVar(fields.color),
    deleteTarget:
      view.status === "confirming-delete"
        ? events.find((event) => event.id === view.eventId)
        : undefined,
    dispatch,
    handleConfirmDelete,
    handleCreateSubmit,
    handleSaveEdit,
    icsTransfer,
    isEditingMetadata,
    nextRequestId,
    openDetailEvent:
      openRowId !== null
        ? events.find((event) => event.id === openRowId)
        : undefined,
    openDetailRow: openRowId !== null ? rowById.get(openRowId) : undefined,
    openRow,
    today: localTodayIso(),
    view,
  };
}

function CalendarTransferNotice({
  canRetry,
  icsTransfer,
}: {
  readonly canRetry: boolean;
  readonly icsTransfer: ReturnType<typeof useCalendarDocumentIcsTransfer>;
}) {
  const { pendingRetryCount, retryFailedImport, transfer } = icsTransfer;
  if (transfer.status !== "notice") return null;
  return (
    <MiniAppStatus
      as="div"
      role={transfer.tone === "error" ? "alert" : "status"}
      tone={transfer.tone === "error" ? "error" : "muted"}
    >
      {transfer.message}
      {canRetry && pendingRetryCount > 0 ? (
        <MiniAppButton
          onClick={() => void retryFailedImport()}
          type="button"
          variant="ghost"
        >
          {`Retry ${pendingRetryCount} Failed`}
        </MiniAppButton>
      ) : null}
    </MiniAppStatus>
  );
}

function CalendarDocumentBody(params: {
  initialEditing?: boolean | undefined;
  localId: string;
}) {
  const { openMiniApp } = useAppNavigationActions();
  const state = useCalendarDocumentBodyState(params.initialEditing);
  const { calendar } = state;
  const { canWrite, currentAuthorId, events, fields, ready, resolveRowWriter } =
    calendar;

  return (
    <div className="calendar-doc">
      <CalendarHeaderFields
        disabled={!ready || !canWrite}
        fields={fields}
        isEditing={state.isEditingMetadata}
        onChange={calendar.setCalendarFields}
      />
      <CalendarDocumentToolbar
        canWrite={canWrite}
        creating={state.view.status === "creating"}
        eventCount={events.length}
        exporting={state.icsTransfer.transfer.status === "exporting"}
        importing={state.icsTransfer.transfer.status === "importing"}
        onCreate={() =>
          state.dispatch({
            requestId: state.nextRequestId(),
            type: "create-opened",
          })
        }
        onExportIcs={() => void state.icsTransfer.exportIcs()}
        onImportIcsFile={(file) => void state.icsTransfer.importIcsFile(file)}
        onOpenInCalendar={() =>
          openMiniApp({
            appId: "calendar",
            pathSegments: ["calendars", params.localId],
          })
        }
        ready={ready}
      />
      <CalendarTransferNotice
        canRetry={ready && canWrite}
        icsTransfer={state.icsTransfer}
      />
      {state.view.status === "creating" ? (
        <CalendarCreateEventSection
          disabled={!ready || !canWrite}
          onCancel={() => state.dispatch({ type: "editor-closed" })}
          onSubmit={state.handleCreateSubmit}
          today={state.today}
        />
      ) : null}
      <CalendarDocumentEventsSection
        colorCssVar={state.colorCssVar}
        canWrite={canWrite}
        currentAuthorId={currentAuthorId}
        dispatch={state.dispatch}
        events={events}
        nextRequestId={state.nextRequestId}
        onOpenRow={state.openRow}
        onSaveEdit={state.handleSaveEdit}
        ready={ready}
        resolveRowWriter={resolveRowWriter}
        rowById={calendar.rowById}
        today={state.today}
        view={state.view}
      />
      {state.openDetailEvent && state.openDetailRow ? (
        <CalendarEventRowDetail
          currentAuthorId={currentAuthorId}
          event={state.openDetailEvent}
          resolveRowWriter={resolveRowWriter}
          row={state.openDetailRow}
        />
      ) : null}
      {state.deleteTarget ? (
        <CalendarDeleteDialog
          eventTitle={state.deleteTarget.title}
          onCancel={() => state.dispatch({ type: "delete-cancelled" })}
          onConfirm={state.handleConfirmDelete}
        />
      ) : null}
    </div>
  );
}

function CalendarDocument(params: {
  containerId: string | null;
  initialEditing?: boolean | undefined;
  localId: string;
}) {
  return (
    <StructuredDocument
      fields={
        <CalendarDocumentBody
          initialEditing={params.initialEditing}
          localId={params.localId}
        />
      }
    />
  );
}

export const CalendarDocumentApp = createDocumentTypeApp(
  CALENDAR_DOCUMENT_KIND,
  CalendarDocument,
);
