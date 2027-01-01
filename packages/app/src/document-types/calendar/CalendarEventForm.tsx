import {
  type CalendarEventDraft,
  validateCalendarEventDraft,
} from "@tearleads/app-domain/document-types/calendar/calendarEventFields";
import {
  addDaysIso,
  diffDaysIso,
} from "@tearleads/app-domain/document-types/calendar/calendarRecurrence";
import { isValidIsoCalendarDate } from "@tearleads/client-sdk";
import { type FormEvent, type ReactNode, useId, useRef, useState } from "react";
import {
  MiniAppActions,
  MiniAppButton,
  MiniAppCheckbox,
  MiniAppTextarea,
} from "../../components/mini-app/MiniAppLayout";
import { CalendarEventRepeatFields } from "./CalendarEventRepeatFields";
import {
  type CalendarEventFieldsProps,
  CalendarFormError,
  CalendarFormField,
  CalendarFormInput,
} from "./CalendarFormParts";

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

function CalendarEventTimeRangeFields(params: CalendarEventFieldsProps) {
  const { disabled, draft, idPrefix, onPatch } = params;
  return (
    <div className="calendar-event-form-row">
      <CalendarFormInput
        id={`${idPrefix}-start-time`}
        disabled={disabled}
        label="Start Time"
        onValue={(startTime) => onPatch({ startTime })}
        required
        type="time"
        value={draft.startTime}
      />
      <CalendarFormInput
        id={`${idPrefix}-end-time`}
        disabled={disabled}
        label="End Time"
        onValue={(endTime) => onPatch({ endTime })}
        type="time"
        value={draft.endTime}
      />
    </div>
  );
}

function CalendarEventTimingFields(params: CalendarEventFieldsProps) {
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
        <CalendarFormInput
          id={`${idPrefix}-start-date`}
          disabled={disabled}
          label="Start Date"
          onValue={(startDate) =>
            onPatch({
              endDate: shiftEndDateForStartChange(draft, startDate),
              startDate,
            })
          }
          required
          type="date"
          value={draft.startDate}
        />
        <CalendarFormInput
          id={`${idPrefix}-end-date`}
          disabled={disabled}
          label="End Date"
          min={draft.startDate || undefined}
          onValue={(endDate) => onPatch({ endDate })}
          required
          type="date"
          value={draft.endDate}
        />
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

function CalendarEventDetailsFields(params: CalendarEventFieldsProps) {
  const { disabled, draft, idPrefix, onPatch } = params;
  return (
    <>
      <CalendarFormInput
        id={`${idPrefix}-location`}
        autoComplete="off"
        disabled={disabled}
        label="Location"
        onValue={(location) => onPatch({ location })}
        placeholder="123 Main St"
        value={draft.location}
      />
      <CalendarFormField id={`${idPrefix}-notes`} label="Notes">
        <MiniAppTextarea
          id={`${idPrefix}-notes`}
          disabled={disabled}
          onChange={(event) => onPatch({ notes: event.target.value })}
          rows={3}
          value={draft.notes}
        />
      </CalendarFormField>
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

function CalendarEventFormBody(params: {
  disabled: boolean;
  draft: CalendarEventDraft;
  headerSlot?: ReactNode;
  hideRepeatFields: boolean;
  idPrefix: string;
  onPatch: (patch: Partial<CalendarEventDraft>) => void;
  onRepeatIntervalTextChange: (value: string) => void;
  repeatIntervalText: string;
}) {
  const {
    disabled,
    draft,
    headerSlot,
    hideRepeatFields,
    idPrefix,
    onPatch,
    onRepeatIntervalTextChange,
    repeatIntervalText,
  } = params;
  return (
    <>
      {headerSlot ?? null}
      <CalendarFormInput
        id={`${idPrefix}-title`}
        autoComplete="off"
        disabled={disabled}
        label="Event Title"
        onValue={(title) => onPatch({ title })}
        placeholder="Dentist appointment"
        required
        value={draft.title}
      />
      <CalendarEventTimingFields
        disabled={disabled}
        draft={draft}
        idPrefix={idPrefix}
        onPatch={onPatch}
      />
      {hideRepeatFields ? null : (
        <CalendarEventRepeatFields
          disabled={disabled}
          draft={draft}
          idPrefix={idPrefix}
          onPatch={onPatch}
          onRepeatIntervalTextChange={onRepeatIntervalTextChange}
          repeatIntervalText={repeatIntervalText}
        />
      )}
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
  hideRepeatFields?: boolean | undefined;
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
    hideRepeatFields = false,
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
        hideRepeatFields={hideRepeatFields}
        idPrefix={idPrefix}
        onPatch={patchDraft}
        onRepeatIntervalTextChange={(value) => {
          setRepeatIntervalText(value);
          setError(null);
        }}
        repeatIntervalText={repeatIntervalText}
      />
      <CalendarFormError message={error} />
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
