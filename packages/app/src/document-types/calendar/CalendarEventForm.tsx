import {
  CALENDAR_REPEAT_OPTIONS,
  type CalendarEventDraft,
  validateCalendarEventDraft,
} from "@tearleads/app-domain/document-types/calendar/calendarEventFields";
import {
  addDaysIso,
  diffDaysIso,
} from "@tearleads/app-domain/document-types/calendar/calendarRecurrence";
import {
  isDocumentCalendarRecurrence,
  isValidIsoCalendarDate,
} from "@tearleads/client-sdk";
import { type FormEvent, type ReactNode, useId, useRef, useState } from "react";
import {
  MiniAppActions,
  MiniAppButton,
  MiniAppCheckbox,
  MiniAppInput,
  MiniAppSelect,
  MiniAppTextarea,
} from "../../components/mini-app/MiniAppLayout";

function shiftEndDateForStartChange(
  draft: CalendarEventDraft,
  nextStartDate: string,
): string {
  if (
    isValidIsoCalendarDate(draft.startDate) &&
    isValidIsoCalendarDate(draft.endDate) &&
    isValidIsoCalendarDate(nextStartDate) &&
    draft.endDate >= draft.startDate
  ) {
    const durationDays = diffDaysIso(draft.startDate, draft.endDate);
    return addDaysIso(nextStartDate, durationDays);
  }
  return draft.endDate.length === 0 || draft.endDate < nextStartDate
    ? nextStartDate
    : draft.endDate;
}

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
                endDate: shiftEndDateForStartChange(draft, startDate),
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
  onRepeatIntervalTextChange: (value: string) => void;
  repeatIntervalText: string;
}) {
  const {
    disabled,
    draft,
    idPrefix,
    onPatch,
    onRepeatIntervalTextChange,
    repeatIntervalText,
  } = params;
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
              if (value === "") {
                onRepeatIntervalTextChange("1");
              }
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
              inputMode="numeric"
              max={999}
              min={1}
              onChange={(event) =>
                onRepeatIntervalTextChange(event.target.value)
              }
              type="number"
              value={repeatIntervalText}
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

function resolveSubmittedDraft(
  draft: CalendarEventDraft,
  repeatIntervalText: string,
): CalendarEventDraft {
  if (draft.repeat === "") {
    return { ...draft, repeatInterval: 1 };
  }
  const trimmed = repeatIntervalText.trim();
  const parsed = /^\d+$/u.test(trimmed) ? Number(trimmed) : Number.NaN;
  return { ...draft, repeatInterval: parsed };
}

function CalendarEventTitleField(params: {
  disabled: boolean;
  idPrefix: string;
  onChange: (title: string) => void;
  title: string;
}) {
  const { disabled, idPrefix, onChange, title } = params;
  return (
    <label className="calendar-event-form-field" htmlFor={`${idPrefix}-title`}>
      <span>Event Title</span>
      <MiniAppInput
        id={`${idPrefix}-title`}
        autoComplete="off"
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
        placeholder="Dentist appointment"
        required
        value={title}
      />
    </label>
  );
}

function CalendarEventFormBody(params: {
  disabled: boolean;
  draft: CalendarEventDraft;
  headerSlot?: ReactNode;
  idPrefix: string;
  onPatch: (patch: Partial<CalendarEventDraft>) => void;
  onRepeatIntervalTextChange: (value: string) => void;
  repeatIntervalText: string;
}) {
  const {
    disabled,
    draft,
    headerSlot,
    idPrefix,
    onPatch,
    onRepeatIntervalTextChange,
    repeatIntervalText,
  } = params;
  return (
    <>
      {headerSlot ?? null}
      <CalendarEventTitleField
        disabled={disabled}
        idPrefix={idPrefix}
        onChange={(title) => onPatch({ title })}
        title={draft.title}
      />
      <CalendarEventTimingFields
        disabled={disabled}
        draft={draft}
        idPrefix={idPrefix}
        onPatch={onPatch}
      />
      <CalendarEventRepeatFields
        disabled={disabled}
        draft={draft}
        idPrefix={idPrefix}
        onPatch={onPatch}
        onRepeatIntervalTextChange={onRepeatIntervalTextChange}
        repeatIntervalText={repeatIntervalText}
      />
      <CalendarEventDetailsFields
        disabled={disabled}
        draft={draft}
        idPrefix={idPrefix}
        onPatch={onPatch}
      />
    </>
  );
}

export function CalendarEventForm(params: {
  disabled?: boolean | undefined;
  headerSlot?: ReactNode;
  initialDraft: CalendarEventDraft;
  onCancel: () => void;
  onDelete?: (() => void) | undefined;
  onSubmit: (
    draft: CalendarEventDraft,
    baseline: CalendarEventDraft,
  ) => boolean | Promise<boolean>;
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
  // Capture the baseline once on open so concurrent peer changes to untouched
  // cells are preserved when diffing on save.
  const baselineRef = useRef<CalendarEventDraft>(initialDraft);
  const submittingRef = useRef(false);
  const [draft, setDraft] = useState<CalendarEventDraft>(initialDraft);
  const [repeatIntervalText, setRepeatIntervalText] = useState<string>(
    String(initialDraft.repeatInterval),
  );
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const patchDraft = (patch: Partial<CalendarEventDraft>) => {
    setDraft((current) => ({ ...current, ...patch }));
    setError(null);
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (disabled || submittingRef.current) return;
    const resolved = resolveSubmittedDraft(draft, repeatIntervalText);
    const validationError = validateCalendarEventDraft(resolved);
    if (validationError !== null) {
      setError(validationError);
      return;
    }
    submittingRef.current = true;
    setError(null);
    setSubmitting(true);
    try {
      const saved = await onSubmit(resolved, baselineRef.current);
      if (!saved) {
        setError("Could not save event. Please try again.");
      }
    } finally {
      submittingRef.current = false;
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
      <CalendarEventFormBody
        disabled={controlsDisabled}
        draft={draft}
        headerSlot={headerSlot}
        idPrefix={idPrefix}
        onPatch={patchDraft}
        onRepeatIntervalTextChange={(value) => {
          setRepeatIntervalText(value);
          setError(null);
        }}
        repeatIntervalText={repeatIntervalText}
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
