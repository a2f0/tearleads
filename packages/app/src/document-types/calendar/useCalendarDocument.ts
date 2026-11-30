import { isDatabaseUnavailableError } from "@tearleads/client-sdk";
import { useCallback, useMemo } from "react";
import { useLog } from "../../providers/logging/LogProvider";
import { useDocument } from "../../stores/documents/DocumentsProvider";
import {
  CALENDAR_DOCUMENT_KIND,
  type CalendarDocumentFields,
  readCalendarFieldValues,
} from "./calendarDocumentDefinition";
import {
  type CalendarEventDraft,
  type CalendarEventRecord,
  calendarEventDraftToRowFields,
  diffCalendarEventRowFields,
  readCalendarEventFromRow,
} from "./calendarEventFields";

function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareStartDate(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return 1;
  if (b.length === 0) return -1;
  return compareLex(a, b);
}

function compareEvents(a: CalendarEventRecord, b: CalendarEventRecord): number {
  return (
    compareStartDate(a.startDate, b.startDate) ||
    Number(b.allDay) - Number(a.allDay) ||
    compareLex(a.startTime, b.startTime) ||
    a.title.localeCompare(b.title) ||
    compareLex(a.id, b.id)
  );
}

export function useCalendarDocument() {
  const document = useDocument();
  const { addRow, canWrite, removeRow, setStructuredFields, updateRowFields } =
    document;
  const { logError } = useLog();

  const fields = useMemo(
    () => readCalendarFieldValues(document.structuredFields),
    [document.structuredFields],
  );

  const events = useMemo(
    () => document.rows.map(readCalendarEventFromRow).sort(compareEvents),
    [document.rows],
  );

  const runWrite = useCallback(
    async (action: () => Promise<unknown>, context: string) => {
      if (!canWrite) return false;
      try {
        await action();
        return true;
      } catch (error) {
        if (!isDatabaseUnavailableError(error)) {
          logError(context, error);
        }
        return false;
      }
    },
    [canWrite, logError],
  );

  const setCalendarFields = useCallback(
    (patch: Partial<CalendarDocumentFields>) => {
      void runWrite(
        () => setStructuredFields(CALENDAR_DOCUMENT_KIND, patch),
        "Failed to save calendar settings",
      );
    },
    [runWrite, setStructuredFields],
  );

  const addEvent = useCallback(
    (draft: CalendarEventDraft) =>
      runWrite(
        () => addRow(calendarEventDraftToRowFields(draft)),
        "Failed to add calendar event",
      ),
    [addRow, runWrite],
  );

  const updateEvent = useCallback(
    (id: string, previous: CalendarEventDraft, next: CalendarEventDraft) => {
      const patch = diffCalendarEventRowFields(previous, next);
      if (Object.keys(patch).length === 0) {
        return Promise.resolve(true);
      }
      return runWrite(
        () => updateRowFields(id, patch),
        "Failed to update calendar event",
      );
    },
    [runWrite, updateRowFields],
  );

  const removeEvent = useCallback(
    (id: string) =>
      runWrite(() => removeRow(id), "Failed to delete calendar event"),
    [removeRow, runWrite],
  );

  return {
    addEvent,
    canWrite,
    events,
    fields,
    ready: document.ready,
    removeEvent,
    setCalendarFields,
    updateEvent,
  };
}
