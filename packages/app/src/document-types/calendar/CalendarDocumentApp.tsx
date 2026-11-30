import {
  type FormEvent,
  useEffect,
  useId,
  useMemo,
  useReducer,
  useRef,
} from "react";
import { PlusIcon } from "../../components/icons/themedIcons";
import {
  MiniAppActions,
  MiniAppButton,
  MiniAppModalBackdrop,
  MiniAppModalForm,
  MiniAppModalPanel,
  useModalEscapeAndFocusRestore,
} from "../../components/mini-app/MiniAppLayout";
import { createDocumentTypeApp } from "../shared/createDocumentTypeApp";
import {
  StructuredDocument,
  StructuredDocumentField,
  StructuredDocumentFields,
  StructuredDocumentReadFields,
  useStructuredDocumentEditAction,
  useStructuredDocumentEditing,
} from "../shared/StructuredDocument";
import { CalendarColorPicker } from "./CalendarColorPicker";
import { CalendarEventForm } from "./CalendarEventForm";
import {
  CALENDAR_COLORS,
  resolveCalendarColorCssVar,
  resolveCalendarColorId,
} from "./calendarColors";
import {
  CALENDAR_DOCUMENT_KIND,
  CALENDAR_FIELDS,
  type CalendarDocumentFields,
} from "./calendarDocumentDefinition";
import {
  type CalendarDocumentViewEvent,
  type CalendarDocumentViewState,
  initialCalendarDocumentViewState,
  transitionCalendarDocumentView,
} from "./calendarDocumentMachine";
import {
  type CalendarEventRecord,
  calendarRepeatLabel,
  createEmptyCalendarEventDraft,
} from "./calendarEventFields";
import {
  addDaysIso,
  expandCalendarOccurrences,
  localTodayIso,
} from "./calendarRecurrence";
import { useCalendarDocument } from "./useCalendarDocument";
import "./CalendarDocument.css";

function formatEventTimePart(event: CalendarEventRecord): string {
  if (event.allDay) return "All day";
  if (event.endTime) return `${event.startTime}–${event.endTime}`;
  return event.startTime;
}

function formatEventSchedule(
  event: CalendarEventRecord,
  today: string,
): string {
  const datePart =
    event.endDate && event.endDate !== event.startDate
      ? `${event.startDate} – ${event.endDate}`
      : event.startDate;
  const timePart = formatEventTimePart(event);
  const base = timePart ? `${datePart} · ${timePart}` : datePart;
  if (event.repeat === "" || event.startDate >= today) {
    return base;
  }
  const next = expandCalendarOccurrences(
    {
      ...event,
      endTime: event.endTime || null,
      repeatUntil: event.repeatUntil || null,
      startTime: event.startTime || null,
    },
    today,
    addDaysIso(today, 366),
    event.id,
  )[0];
  return next ? `${base} · Next ${next.occurrenceDate}` : base;
}

function CalendarHeaderFields(params: {
  disabled: boolean;
  fields: CalendarDocumentFields;
  isEditing: boolean;
  onChange: (patch: Partial<CalendarDocumentFields>) => void;
}) {
  const { disabled, fields, isEditing, onChange } = params;
  const id = useId();
  const colorId = resolveCalendarColorId(fields.color);
  const colorOption = CALENDAR_COLORS.find((item) => item.id === colorId);

  if (!isEditing) {
    const readFields = [
      {
        displayValue: colorOption?.label ?? colorId,
        label: "Color",
        value: colorId,
      },
      ...(fields.description.trim().length > 0
        ? [{ label: "Description", value: fields.description }]
        : []),
      ...(fields.timeZone.trim().length > 0
        ? [{ label: "Time Zone", value: fields.timeZone }]
        : []),
    ];
    return <StructuredDocumentReadFields fields={readFields} />;
  }

  return (
    <StructuredDocumentFields>
      {CALENDAR_FIELDS.map((field) => {
        if (field.key === "color") {
          return (
            <div key={field.key} className="structured-document-field">
              <span>{field.label}</span>
              <CalendarColorPicker
                disabled={disabled}
                onChange={(nextColor) => onChange({ color: nextColor })}
                value={fields.color}
              />
            </div>
          );
        }
        return (
          <StructuredDocumentField
            key={field.key}
            inputId={`${id}-${field.key}`}
            label={field.label}
          >
            <input
              id={`${id}-${field.key}`}
              autoComplete="off"
              disabled={disabled}
              onChange={(event) =>
                onChange({ [field.key]: event.target.value })
              }
              placeholder={
                "placeholder" in field ? field.placeholder : undefined
              }
              value={fields[field.key]}
            />
          </StructuredDocumentField>
        );
      })}
    </StructuredDocumentFields>
  );
}

function CalendarDeleteDialog(params: {
  eventTitle: string;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { eventTitle, onCancel, onConfirm } = params;
  const titleId = useId();
  const messageId = useId();
  const cancelButtonRef = useRef<HTMLButtonElement>(null);

  useModalEscapeAndFocusRestore(onCancel, cancelButtonRef);

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    onConfirm();
  };

  return (
    <MiniAppModalBackdrop role="presentation">
      <MiniAppModalPanel
        aria-describedby={messageId}
        aria-labelledby={titleId}
        aria-modal="true"
        role="dialog"
      >
        <MiniAppModalForm onSubmit={handleSubmit}>
          <h2 id={titleId}>Delete event?</h2>
          <p id={messageId}>
            This removes “{eventTitle || "Untitled event"}” from the calendar.
          </p>
          <MiniAppActions>
            <MiniAppButton
              onClick={onCancel}
              ref={cancelButtonRef}
              type="button"
            >
              Cancel
            </MiniAppButton>
            <MiniAppButton type="submit" variant="danger">
              Delete
            </MiniAppButton>
          </MiniAppActions>
        </MiniAppModalForm>
      </MiniAppModalPanel>
    </MiniAppModalBackdrop>
  );
}

function CalendarEventRow(params: {
  accentCssVar: string;
  canWrite: boolean;
  editing: boolean;
  event: CalendarEventRecord;
  onCancelEdit: () => void;
  onDeleteRequest: () => void;
  onOpenEdit: () => void;
  onSaveEdit: (draft: Omit<CalendarEventRecord, "id">) => Promise<void> | void;
  ready: boolean;
}) {
  const {
    accentCssVar,
    canWrite,
    editing,
    event,
    onCancelEdit,
    onDeleteRequest,
    onOpenEdit,
    onSaveEdit,
    ready,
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
    <li className="calendar-doc-event">
      <span
        aria-hidden="true"
        className="calendar-doc-event-accent"
        style={{ backgroundColor: accentCssVar }}
      />
      <div className="calendar-doc-event-body">
        <strong className="calendar-doc-event-title">
          {event.title || "Untitled event"}
        </strong>
        <span className="calendar-doc-event-meta">
          {formatEventSchedule(event, localTodayIso())}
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

function CalendarDocumentEventsSection(params: {
  accentCssVar: string;
  canWrite: boolean;
  dispatch: (event: CalendarDocumentViewEvent) => void;
  events: ReadonlyArray<CalendarEventRecord>;
  onSaveEdit: (
    event: CalendarEventRecord,
    draft: Omit<CalendarEventRecord, "id">,
  ) => Promise<void>;
  ready: boolean;
  view: CalendarDocumentViewState;
}) {
  const { accentCssVar, canWrite, dispatch, events, onSaveEdit, ready, view } =
    params;
  if (events.length === 0) {
    return <p className="calendar-doc-empty">No events yet.</p>;
  }
  return (
    <ul aria-label="Calendar events" className="calendar-doc-events">
      {events.map((event) => (
        <CalendarEventRow
          key={event.id}
          accentCssVar={accentCssVar}
          canWrite={canWrite}
          editing={view.status === "editing" && view.eventId === event.id}
          event={event}
          onCancelEdit={() => dispatch({ type: "editor-closed" })}
          onDeleteRequest={() =>
            dispatch({ eventId: event.id, type: "delete-requested" })
          }
          onOpenEdit={() =>
            dispatch({ eventId: event.id, type: "edit-opened" })
          }
          onSaveEdit={(draft) => onSaveEdit(event, draft)}
          ready={ready}
        />
      ))}
    </ul>
  );
}

function CalendarDocumentBody(params: {
  initialEditing?: boolean | undefined;
}) {
  const calendar = useCalendarDocument();
  const { canWrite, events, fields, ready } = calendar;
  const [isEditingMetadata, , toggleMetadataEditing] =
    useStructuredDocumentEditing(canWrite, params.initialEditing);
  useStructuredDocumentEditAction({
    disabled: !ready || !canWrite,
    id: "calendar-toggle-edit",
    isEditing: isEditingMetadata,
    onToggleEditing: toggleMetadataEditing,
  });

  const [view, dispatch] = useReducer(
    transitionCalendarDocumentView,
    canWrite,
    initialCalendarDocumentViewState,
  );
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

  const accentCssVar = resolveCalendarColorCssVar(fields.color);
  const deleteTarget =
    view.status === "confirming-delete"
      ? events.find((event) => event.id === view.eventId)
      : undefined;

  return (
    <div className="calendar-doc">
      <CalendarHeaderFields
        disabled={!ready || !canWrite}
        fields={fields}
        isEditing={isEditingMetadata}
        onChange={calendar.setCalendarFields}
      />
      <div className="calendar-doc-toolbar">
        <span className="calendar-doc-count">
          {events.length === 1 ? "1 event" : `${events.length} events`}
        </span>
        {canWrite ? (
          <MiniAppButton
            disabled={!ready || view.status === "creating"}
            onClick={() => dispatch({ type: "create-opened" })}
            type="button"
            withIcon
          >
            <PlusIcon aria-hidden size={16} />
            New Event
          </MiniAppButton>
        ) : null}
      </div>
      {view.status === "creating" ? (
        <section aria-label="New event" className="calendar-doc-create-panel">
          <CalendarEventForm
            disabled={!ready || !canWrite}
            initialDraft={createEmptyCalendarEventDraft(localTodayIso())}
            onCancel={() => dispatch({ type: "editor-closed" })}
            onSubmit={async (draft) => {
              const saved = await calendar.addEvent(draft);
              if (saved) dispatch({ type: "create-saved" });
            }}
            submitLabel="Add Event"
          />
        </section>
      ) : null}
      <CalendarDocumentEventsSection
        accentCssVar={accentCssVar}
        canWrite={canWrite}
        dispatch={dispatch}
        events={events}
        onSaveEdit={async (previous, draft) => {
          const saved = await calendar.updateEvent(
            previous.id,
            previous,
            draft,
          );
          if (saved) dispatch({ eventId: previous.id, type: "edit-saved" });
        }}
        ready={ready}
        view={view}
      />
      {deleteTarget ? (
        <CalendarDeleteDialog
          eventTitle={deleteTarget.title}
          onCancel={() => dispatch({ type: "confirmation-settled" })}
          onConfirm={() => {
            void calendar.removeEvent(deleteTarget.id);
            dispatch({ type: "confirmation-settled" });
          }}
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
      fields={<CalendarDocumentBody initialEditing={params.initialEditing} />}
    />
  );
}

export const CalendarDocumentApp = createDocumentTypeApp(
  CALENDAR_DOCUMENT_KIND,
  CalendarDocument,
);
