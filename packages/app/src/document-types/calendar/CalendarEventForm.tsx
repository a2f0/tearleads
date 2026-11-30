import { isDocumentCalendarRecurrence } from "@tearleads/client-sdk";
import { type FormEvent, type ReactNode, useId, useState } from "react";
import {
  MiniAppActions,
  MiniAppButton,
  MiniAppCheckbox,
  MiniAppInput,
  MiniAppSelect,
  MiniAppTextarea,
} from "../../components/mini-app/MiniAppLayout";
import {
  CALENDAR_REPEAT_OPTIONS,
  type CalendarEventDraft,
  validateCalendarEventDraft,
} from "./calendarEventFields";

function CalendarEventTimeRangeFields(params: {
  disabled: boolean;
  draft: CalendarEventDraft;
  idPrefix: string;
  onPatch: (patch: Partial<CalendarEventDraft>) => void;
}) {
  const { disabled, draft, idPrefix, onPatch } = params;
  return (
    <div className="calendar-event-form-row">
      <label
        className="calendar-event-form-field"
        htmlFor={`${idPrefix}-start-time`}
      >
        <span>Start Time</span>
        <MiniAppInput
          id={`${idPrefix}-start-time`}
          disabled={disabled}
          onChange={(event) => onPatch({ startTime: event.target.value })}
          required
          type="time"
          value={draft.startTime}
        />
      </label>
      <label
        className="calendar-event-form-field"
        htmlFor={`${idPrefix}-end-time`}
      >
        <span>End Time</span>
        <MiniAppInput
          id={`${idPrefix}-end-time`}
          disabled={disabled}
          onChange={(event) => onPatch({ endTime: event.target.value })}
          type="time"
          value={draft.endTime}
        />
      </label>
    </div>
  );
}

function CalendarEventTimingFields(params: {
  disabled: boolean;
  draft: CalendarEventDraft;
  idPrefix: string;
  onPatch: (patch: Partial<CalendarEventDraft>) => void;
}) {
  const { disabled, draft, idPrefix, onPatch } = params;
  return (
    <>
      <div className="calendar-event-form-checkbox">
        <MiniAppCheckbox
          id={`${idPrefix}-all-day`}
          checked={draft.allDay}
          disabled={disabled}
          onChange={(event) => {
            const allDay = event.target.checked;
            onPatch({
              allDay,
              endTime: allDay ? "" : draft.endTime || "10:00",
              startTime: allDay ? "" : draft.startTime || "09:00",
            });
          }}
        />
        <label htmlFor={`${idPrefix}-all-day`}>All-day event</label>
      </div>
      <div className="calendar-event-form-row">
        <label
          className="calendar-event-form-field"
          htmlFor={`${idPrefix}-start-date`}
        >
          <span>Start Date</span>
          <MiniAppInput
            id={`${idPrefix}-start-date`}
            disabled={disabled}
            onChange={(event) => {
              const startDate = event.target.value;
              onPatch({
                endDate:
                  draft.endDate.length === 0 || draft.endDate < startDate
                    ? startDate
                    : draft.endDate,
                startDate,
              });
            }}
            required
            type="date"
            value={draft.startDate}
          />
        </label>
        <label
          className="calendar-event-form-field"
          htmlFor={`${idPrefix}-end-date`}
        >
          <span>End Date</span>
          <MiniAppInput
            id={`${idPrefix}-end-date`}
            disabled={disabled}
            min={draft.startDate || undefined}
            onChange={(event) => onPatch({ endDate: event.target.value })}
            required
            type="date"
            value={draft.endDate}
          />
        </label>
      </div>
      {!draft.allDay ? (
        <CalendarEventTimeRangeFields
          disabled={disabled}
          draft={draft}
          idPrefix={idPrefix}
          onPatch={onPatch}
        />
      ) : null}
    </>
  );
}

function CalendarEventRepeatFields(params: {
  disabled: boolean;
  draft: CalendarEventDraft;
  idPrefix: string;
  onPatch: (patch: Partial<CalendarEventDraft>) => void;
}) {
  const { disabled, draft, idPrefix, onPatch } = params;
  return (
    <div className="calendar-event-form-row">
      <label
        className="calendar-event-form-field"
        htmlFor={`${idPrefix}-repeat`}
      >
        <span>Repeat</span>
        <MiniAppSelect
          id={`${idPrefix}-repeat`}
          disabled={disabled}
          onChange={(event) => {
            const { value } = event.target;
            if (isDocumentCalendarRecurrence(value)) {
              onPatch({
                repeat: value,
                repeatInterval: value === "" ? 1 : draft.repeatInterval,
                repeatUntil: value === "" ? "" : draft.repeatUntil,
              });
            }
          }}
          value={draft.repeat}
        >
          {CALENDAR_REPEAT_OPTIONS.map((option) => (
            <option key={option.value || "none"} value={option.value}>
              {option.label}
            </option>
          ))}
        </MiniAppSelect>
      </label>
      {draft.repeat !== "" ? (
        <>
          <label
            className="calendar-event-form-field"
            htmlFor={`${idPrefix}-repeat-interval`}
          >
            <span>Every</span>
            <MiniAppInput
              id={`${idPrefix}-repeat-interval`}
              disabled={disabled}
              max={999}
              min={1}
              onChange={(event) => {
                const parsed = Number(event.target.value);
                onPatch({
                  repeatInterval:
                    Number.isInteger(parsed) && parsed >= 1 ? parsed : 1,
                });
              }}
              type="number"
              value={String(draft.repeatInterval)}
            />
          </label>
          <label
            className="calendar-event-form-field"
            htmlFor={`${idPrefix}-repeat-until`}
          >
            <span>Repeat Until</span>
            <MiniAppInput
              id={`${idPrefix}-repeat-until`}
              disabled={disabled}
              min={draft.startDate || undefined}
              onChange={(event) => onPatch({ repeatUntil: event.target.value })}
              type="date"
              value={draft.repeatUntil}
            />
          </label>
        </>
      ) : null}
    </div>
  );
}

function CalendarEventDetailsFields(params: {
  disabled: boolean;
  draft: CalendarEventDraft;
  idPrefix: string;
  onPatch: (patch: Partial<CalendarEventDraft>) => void;
}) {
  const { disabled, draft, idPrefix, onPatch } = params;
  return (
    <>
      <label
        className="calendar-event-form-field"
        htmlFor={`${idPrefix}-location`}
      >
        <span>Location</span>
        <MiniAppInput
          id={`${idPrefix}-location`}
          autoComplete="off"
          disabled={disabled}
          onChange={(event) => onPatch({ location: event.target.value })}
          placeholder="123 Main St"
          value={draft.location}
        />
      </label>
      <label
        className="calendar-event-form-field"
        htmlFor={`${idPrefix}-notes`}
      >
        <span>Notes</span>
        <MiniAppTextarea
          id={`${idPrefix}-notes`}
          disabled={disabled}
          onChange={(event) => onPatch({ notes: event.target.value })}
          rows={3}
          value={draft.notes}
        />
      </label>
    </>
  );
}

function CalendarEventFormActions(params: {
  disabled: boolean;
  onCancel: () => void;
  onDelete?: (() => void) | undefined;
  submitLabel: string;
  submitting: boolean;
}) {
  const { disabled, onCancel, onDelete, submitLabel, submitting } = params;
  return (
    <MiniAppActions>
      {onDelete ? (
        <MiniAppButton
          disabled={disabled}
          onClick={onDelete}
          type="button"
          variant="danger"
        >
          Delete
        </MiniAppButton>
      ) : null}
      <MiniAppButton disabled={disabled} onClick={onCancel} type="button">
        Cancel
      </MiniAppButton>
      <MiniAppButton disabled={disabled} loading={submitting} type="submit">
        {submitLabel}
      </MiniAppButton>
    </MiniAppActions>
  );
}

export function CalendarEventForm(params: {
  disabled?: boolean | undefined;
  headerSlot?: ReactNode;
  initialDraft: CalendarEventDraft;
  onCancel: () => void;
  onDelete?: (() => void) | undefined;
  onSubmit: (draft: CalendarEventDraft) => void | Promise<void>;
  submitLabel: string;
}) {
  const {
    disabled = false,
    headerSlot,
    initialDraft,
    onCancel,
    onDelete,
    onSubmit,
    submitLabel,
  } = params;
  const idPrefix = useId();
  const [draft, setDraft] = useState<CalendarEventDraft>(initialDraft);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const patchDraft = (patch: Partial<CalendarEventDraft>) => {
    setDraft((current) => ({ ...current, ...patch }));
    setError(null);
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const validationError = validateCalendarEventDraft(draft);
    if (validationError !== null) {
      setError(validationError);
      return;
    }
    setSubmitting(true);
    try {
      await onSubmit(draft);
    } finally {
      setSubmitting(false);
    }
  };

  const controlsDisabled = disabled || submitting;

  return (
    <form
      className="calendar-event-form"
      noValidate
      onSubmit={(event) => {
        void handleSubmit(event);
      }}
    >
      {headerSlot ?? null}
      <label
        className="calendar-event-form-field"
        htmlFor={`${idPrefix}-title`}
      >
        <span>Event Title</span>
        <MiniAppInput
          id={`${idPrefix}-title`}
          autoComplete="off"
          disabled={controlsDisabled}
          onChange={(event) => patchDraft({ title: event.target.value })}
          placeholder="Dentist appointment"
          required
          value={draft.title}
        />
      </label>
      <CalendarEventTimingFields
        disabled={controlsDisabled}
        draft={draft}
        idPrefix={idPrefix}
        onPatch={patchDraft}
      />
      <CalendarEventRepeatFields
        disabled={controlsDisabled}
        draft={draft}
        idPrefix={idPrefix}
        onPatch={patchDraft}
      />
      <CalendarEventDetailsFields
        disabled={controlsDisabled}
        draft={draft}
        idPrefix={idPrefix}
        onPatch={patchDraft}
      />
      {error ? (
        <p className="calendar-event-form-error" role="alert">
          {error}
        </p>
      ) : null}
      <CalendarEventFormActions
        disabled={controlsDisabled}
        onCancel={onCancel}
        onDelete={onDelete}
        submitLabel={submitLabel}
        submitting={submitting}
      />
    </form>
  );
}
