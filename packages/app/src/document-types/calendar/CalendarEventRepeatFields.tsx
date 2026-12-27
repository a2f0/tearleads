import {
  CALENDAR_REPEAT_OPTIONS,
  type CalendarEventDraft,
} from "@tearleads/app-domain/document-types/calendar/calendarEventFields";
import { withoutExcludedOccurrenceDate } from "@tearleads/app-domain/document-types/calendar/calendarEventOverrides";
import { isDocumentCalendarRecurrence } from "@tearleads/client-sdk";
import {
  MiniAppButton,
  MiniAppInput,
  MiniAppSelect,
} from "../../components/mini-app/MiniAppLayout";

export function CalendarEventRepeatFields(params: {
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
    <>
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
                onChange={(event) =>
                  onPatch({ repeatUntil: event.target.value })
                }
                type="date"
                value={draft.repeatUntil}
              />
            </label>
          </>
        ) : null}
      </div>
      {draft.repeat !== "" && draft.exdates.length > 0 ? (
        <div className="calendar-event-exdates">
          <span className="calendar-event-exdates-label">
            Skipped occurrences
          </span>
          <p className="calendar-event-exdates-note">
            Restoring a date that was edited separately will show both events.
          </p>
          <ul
            aria-label="Skipped occurrences"
            className="calendar-event-exdates-list"
          >
            {draft.exdates.map((date) => (
              <li key={date} className="calendar-event-exdates-item">
                <span>{date}</span>
                <MiniAppButton
                  aria-label={`Restore ${date}`}
                  disabled={disabled}
                  onClick={() =>
                    onPatch({
                      exdates: withoutExcludedOccurrenceDate(draft, date)
                        .exdates,
                    })
                  }
                  type="button"
                  variant="ghost"
                >
                  Restore
                </MiniAppButton>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </>
  );
}
