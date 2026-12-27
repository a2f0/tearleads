import type { CalendarEventDraft } from "@tearleads/app-domain/document-types/calendar/calendarEventFields";
import type { CalendarSourceRow } from "@tearleads/client-sdk";
import { useCallback, useEffect, useId, useState } from "react";
import { MiniAppSelect } from "../../../components/mini-app/MiniAppLayout";

export interface CalendarEventWriter {
  readonly addEvent: (draft: CalendarEventDraft) => Promise<boolean>;
  readonly canWrite: boolean;
  readonly ready: boolean;
}

export function CalendarTargetSelect(params: {
  readonly disabled: boolean;
  readonly missingSelectedTarget: boolean;
  readonly onChange: (localId: string) => void;
  readonly value: string;
  readonly writableCalendars: ReadonlyArray<CalendarSourceRow>;
}) {
  const {
    disabled,
    missingSelectedTarget,
    onChange,
    value,
    writableCalendars,
  } = params;
  const selectId = useId();
  return (
    <div className="calendar-event-form-field">
      <label className="calendar-event-form-field" htmlFor={selectId}>
        <span>Calendar</span>
        <MiniAppSelect
          disabled={disabled}
          id={selectId}
          onChange={(event) => onChange(event.target.value)}
          value={value}
        >
          {missingSelectedTarget ? (
            <option disabled value="">
              Choose a calendar…
            </option>
          ) : null}
          {writableCalendars.map((calendar) => (
            <option key={calendar.localId} value={calendar.localId}>
              {calendar.title}
            </option>
          ))}
        </MiniAppSelect>
      </label>
      {missingSelectedTarget ? (
        <p className="calendar-event-form-error" role="alert">
          The selected calendar is no longer writable. Choose another calendar
          to continue.
        </p>
      ) : null}
    </div>
  );
}

export function defaultWritableCalendarId(
  writableCalendars: ReadonlyArray<CalendarSourceRow>,
  hiddenCalendarSet: ReadonlySet<string>,
): string {
  return (
    writableCalendars.find((c) => !hiddenCalendarSet.has(c.localId))?.localId ??
    writableCalendars[0]?.localId ??
    ""
  );
}

export function useSelectedCalendarWriter(
  writableCalendars: ReadonlyArray<CalendarSourceRow>,
  hiddenCalendarSet: ReadonlySet<string>,
) {
  const [selectedId, setSelectedId] = useState<string>(() =>
    defaultWritableCalendarId(writableCalendars, hiddenCalendarSet),
  );
  const [targetWriter, setTargetWriter] = useState<{
    readonly localId: string;
    readonly writer: CalendarEventWriter;
  } | null>(null);
  const handleWriterChange = useCallback(
    (localId: string, writer: CalendarEventWriter) =>
      setTargetWriter({ localId, writer }),
    [],
  );
  useEffect(() => {
    if (selectedId !== "" || writableCalendars.length === 0) return;
    setSelectedId(
      defaultWritableCalendarId(writableCalendars, hiddenCalendarSet),
    );
  }, [hiddenCalendarSet, selectedId, writableCalendars]);
  const target =
    selectedId === ""
      ? null
      : (writableCalendars.find((item) => item.localId === selectedId) ?? null);
  const missingSelectedTarget =
    selectedId !== "" && target === null && writableCalendars.length > 0;
  const activeWriter =
    target && targetWriter?.localId === target.localId
      ? targetWriter.writer
      : null;
  return {
    activeWriter,
    handleWriterChange,
    missingSelectedTarget,
    setSelectedId,
    target,
  };
}
