import type { CalendarEventDraft } from "@tearleads/app-domain/document-types/calendar/calendarEventFields";
import type { CalendarSourceRow } from "@tearleads/client-sdk";
import { useCallback, useEffect, useState } from "react";
import { CalendarPlaceSelect } from "./CalendarDialogParts";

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
  return (
    <CalendarPlaceSelect
      disabled={params.disabled}
      label="Calendar"
      missing={params.missingSelectedTarget}
      noun="calendar"
      onChange={params.onChange}
      options={params.writableCalendars.map((calendar) => ({
        id: calendar.localId,
        label: calendar.title,
      }))}
      value={params.value}
    />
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
