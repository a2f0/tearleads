import {
  type CalendarEventDraft,
  type CalendarEventRecord,
  calendarRepeatLabel,
} from "@tearleads/app-domain/document-types/calendar/calendarEventFields";
import type { DocumentRow } from "@tearleads/client-sdk";
import { MiniAppButton } from "../../components/mini-app/MiniAppLayout";
import type { RowWriterResolver } from "../../stores/documents/useDocumentRowWriters";
import { formatRowAttribution } from "../shared/blame/rowAttribution";
import { resolveTrackerRowWriter } from "../shared/tracker/trackerRows";
import { CalendarEventForm } from "./CalendarEventForm";
import type {
  CalendarDocumentViewEvent,
  CalendarDocumentViewState,
} from "./calendarDocumentMachine";
import { formatCalendarEventSchedule } from "./calendarEventFormat";

function CalendarEventRow(params: {
  attribution: string | null;
  colorCssVar: string;
  canWrite: boolean;
  editing: boolean;
  event: CalendarEventRecord;
  onCancelEdit: () => void;
  onDeleteRequest: () => void;
  onOpenDetails: ((opener: HTMLElement) => void) | undefined;
  onOpenEdit: () => void;
  onSaveEdit: (
    draft: CalendarEventDraft,
    baseline: CalendarEventDraft,
  ) => Promise<boolean>;
  ready: boolean;
  today: string;
}) {
  const {
    attribution,
    colorCssVar,
    canWrite,
    editing,
    event,
    onCancelEdit,
    onDeleteRequest,
    onOpenDetails,
    onOpenEdit,
    onSaveEdit,
    ready,
    today,
  } = params;
  const repeatText = calendarRepeatLabel(event.repeat, event.repeatInterval);
  const label = event.title || "Untitled event";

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
        <strong className="calendar-doc-event-title">{label}</strong>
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
        {attribution ? (
          <span className="calendar-doc-event-meta">{attribution}</span>
        ) : null}
      </div>
      <div className="calendar-doc-event-actions">
        {onOpenDetails ? (
          <MiniAppButton
            aria-label={`Details for ${label}`}
            onClick={(clickEvent) => onOpenDetails(clickEvent.currentTarget)}
            type="button"
            variant="ghost"
          >
            Details
          </MiniAppButton>
        ) : null}
        {canWrite ? (
          <MiniAppButton
            aria-label={`Edit ${label}`}
            disabled={!ready}
            onClick={onOpenEdit}
            type="button"
            variant="ghost"
          >
            Edit
          </MiniAppButton>
        ) : null}
      </div>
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

export function CalendarDocumentEventsSection(params: {
  colorCssVar: string;
  canWrite: boolean;
  currentAuthorId: string | null;
  dispatch: (event: CalendarDocumentViewEvent) => void;
  events: ReadonlyArray<CalendarEventRecord>;
  nextRequestId: () => number;
  onOpenRow: (rowId: string, opener: HTMLElement) => void;
  onSaveEdit: (
    eventId: string,
    baseline: CalendarEventDraft,
    draft: CalendarEventDraft,
  ) => Promise<boolean>;
  ready: boolean;
  resolveRowWriter: RowWriterResolver;
  rowById: ReadonlyMap<string, DocumentRow>;
  today: string;
  view: CalendarDocumentViewState;
}) {
  const {
    colorCssVar,
    canWrite,
    currentAuthorId,
    dispatch,
    events,
    nextRequestId,
    onOpenRow,
    onSaveEdit,
    ready,
    resolveRowWriter,
    rowById,
    today,
    view,
  } = params;
  if (events.length === 0) {
    return <p className="calendar-doc-empty">No events yet.</p>;
  }
  return (
    <ul aria-label="Calendar events" className="calendar-doc-events">
      {events.map((event) => {
        const row = rowById.get(event.id);
        const attribution = row
          ? formatRowAttribution({
              currentAuthorId,
              updatedAt: row.updatedAt,
              updatedBy: resolveTrackerRowWriter(
                row.updatedByPeer,
                row.updatedBy,
                resolveRowWriter,
              ),
            })
          : null;
        return (
          <CalendarEventRow
            key={event.id}
            attribution={attribution}
            colorCssVar={colorCssVar}
            canWrite={canWrite}
            editing={isRowEditing(view, event.id)}
            event={event}
            onCancelEdit={() => dispatch({ type: "editor-closed" })}
            onDeleteRequest={() =>
              dispatch({ eventId: event.id, type: "delete-requested" })
            }
            onOpenDetails={
              row ? (opener) => onOpenRow(event.id, opener) : undefined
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
        );
      })}
    </ul>
  );
}
