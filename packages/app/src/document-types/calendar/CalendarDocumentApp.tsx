import { resolveCalendarColorCssVar } from "@tearleads/app-domain/document-types/calendar/calendarColors";
import { CALENDAR_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/calendar/calendarDocumentDefinition";
import {
  type CalendarEventDraft,
  type CalendarEventRecord,
  calendarRepeatLabel,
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
import {
  StructuredDocument,
  useStructuredDocumentEditAction,
  useStructuredDocumentEditing,
} from "../shared/StructuredDocument";
import {
  CalendarDeleteDialog,
  CalendarDocumentToolbar,
  CalendarHeaderFields,
} from "./CalendarDocumentParts";
import { CalendarEventForm } from "./CalendarEventForm";
import {
  type CalendarDocumentViewEvent,
  type CalendarDocumentViewState,
  initialCalendarDocumentViewState,
  transitionCalendarDocumentView,
} from "./calendarDocumentMachine";
import { formatCalendarEventSchedule } from "./calendarEventFormat";
import { useCalendarDocument } from "./useCalendarDocument";
import { useCalendarDocumentIcsTransfer } from "./useCalendarDocumentIcsTransfer";
import "./CalendarDocument.css";

function CalendarEventRow(params: {
  colorCssVar: string;
  canWrite: boolean;
  editing: boolean;
  event: CalendarEventRecord;
  onCancelEdit: () => void;
  onDeleteRequest: () => void;
  onOpenEdit: () => void;
  onSaveEdit: (
    draft: CalendarEventDraft,
    baseline: CalendarEventDraft,
  ) => Promise<boolean>;
  ready: boolean;
  today: string;
}) {
  const {
    colorCssVar,
    canWrite,
    editing,
    event,
    onCancelEdit,
    onDeleteRequest,
    onOpenEdit,
    onSaveEdit,
    ready,
    today,
  } = params;
  const repeatText = calendarRepeatLabel(event.repeat, event.repeatInterval);

  if (editing) {
    return (
      <li className="calendar-doc-event calendar-doc-event--editing">
        <CalendarEventForm
          disabled={!ready || !canWrite}
          initialDraft={event}
          onCancel={onCancelEdit}
          onDelete={onDeleteRequest}
          onSubmit={onSaveEdit}
          submitLabel="Save Event"
        />
      </li>
    );
  }

  return (
    <li className="calendar-doc-event" style={{ backgroundColor: colorCssVar }}>
      <div className="calendar-doc-event-body">
        <strong className="calendar-doc-event-title">
          {event.title || "Untitled event"}
        </strong>
        <span className="calendar-doc-event-meta">
          {formatCalendarEventSchedule(event, today)}
          {repeatText ? ` · ${repeatText}` : ""}
        </span>
        {event.location ? (
          <span className="calendar-doc-event-meta">{event.location}</span>
        ) : null}
        {event.notes ? (
          <p className="calendar-doc-event-notes">{event.notes}</p>
        ) : null}
      </div>
      {canWrite ? (
        <MiniAppButton
          aria-label={`Edit ${event.title || "Untitled event"}`}
          disabled={!ready}
          onClick={onOpenEdit}
          type="button"
          variant="ghost"
        >
          Edit
        </MiniAppButton>
      ) : null}
    </li>
  );
}

function isRowEditing(
  view: CalendarDocumentViewState,
  eventId: string,
): boolean {
  if (view.status === "editing") return view.eventId === eventId;
  return (
    view.status === "confirming-delete" &&
    view.eventId === eventId &&
    view.returnRequestId !== null
  );
}

function CalendarDocumentEventsSection(params: {
  colorCssVar: string;
  canWrite: boolean;
  dispatch: (event: CalendarDocumentViewEvent) => void;
  events: ReadonlyArray<CalendarEventRecord>;
  nextRequestId: () => number;
  onSaveEdit: (
    eventId: string,
    baseline: CalendarEventDraft,
    draft: CalendarEventDraft,
  ) => Promise<boolean>;
  ready: boolean;
  today: string;
  view: CalendarDocumentViewState;
}) {
  const {
    colorCssVar,
    canWrite,
    dispatch,
    events,
    nextRequestId,
    onSaveEdit,
    ready,
    today,
    view,
  } = params;
  if (events.length === 0) {
    return <p className="calendar-doc-empty">No events yet.</p>;
  }
  return (
    <ul aria-label="Calendar events" className="calendar-doc-events">
      {events.map((event) => (
        <CalendarEventRow
          key={event.id}
          colorCssVar={colorCssVar}
          canWrite={canWrite}
          editing={isRowEditing(view, event.id)}
          event={event}
          onCancelEdit={() => dispatch({ type: "editor-closed" })}
          onDeleteRequest={() =>
            dispatch({ eventId: event.id, type: "delete-requested" })
          }
          onOpenEdit={() =>
            dispatch({
              eventId: event.id,
              requestId: nextRequestId(),
              type: "edit-opened",
            })
          }
          onSaveEdit={(draft, baseline) =>
            onSaveEdit(event.id, baseline, draft)
          }
          ready={ready}
          today={today}
        />
      ))}
    </ul>
  );
}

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
  const { canWrite, events, fields, ready } = calendar;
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
  const {
    calendar,
    colorCssVar,
    deleteTarget,
    dispatch,
    handleConfirmDelete,
    handleCreateSubmit,
    handleSaveEdit,
    icsTransfer,
    isEditingMetadata,
    nextRequestId,
    today,
    view,
  } = useCalendarDocumentBodyState(params.initialEditing);
  const { canWrite, events, fields, ready } = calendar;

  return (
    <div className="calendar-doc">
      <CalendarHeaderFields
        disabled={!ready || !canWrite}
        fields={fields}
        isEditing={isEditingMetadata}
        onChange={calendar.setCalendarFields}
      />
      <CalendarDocumentToolbar
        canWrite={canWrite}
        creating={view.status === "creating"}
        eventCount={events.length}
        exporting={icsTransfer.transfer.status === "exporting"}
        importing={icsTransfer.transfer.status === "importing"}
        onCreate={() =>
          dispatch({ requestId: nextRequestId(), type: "create-opened" })
        }
        onExportIcs={() => void icsTransfer.exportIcs()}
        onImportIcsFile={(file) => void icsTransfer.importIcsFile(file)}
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
        icsTransfer={icsTransfer}
      />
      {view.status === "creating" ? (
        <CalendarCreateEventSection
          disabled={!ready || !canWrite}
          onCancel={() => dispatch({ type: "editor-closed" })}
          onSubmit={handleCreateSubmit}
          today={today}
        />
      ) : null}
      <CalendarDocumentEventsSection
        colorCssVar={colorCssVar}
        canWrite={canWrite}
        dispatch={dispatch}
        events={events}
        nextRequestId={nextRequestId}
        onSaveEdit={handleSaveEdit}
        ready={ready}
        today={today}
        view={view}
      />
      {deleteTarget ? (
        <CalendarDeleteDialog
          eventTitle={deleteTarget.title}
          onCancel={() => dispatch({ type: "delete-cancelled" })}
          onConfirm={handleConfirmDelete}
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
