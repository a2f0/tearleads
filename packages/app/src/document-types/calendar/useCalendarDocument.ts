import {
  CALENDAR_DOCUMENT_KIND,
  type CalendarDocumentFields,
  readCalendarFieldValues,
} from "@tearleads/app-domain/document-types/calendar/calendarDocumentDefinition";
import {
  type CalendarEventDraft,
  calendarEventDraftToRowFields,
  compareCalendarEvents,
  diffCalendarEventRowFields,
  readCalendarEventFromRow,
} from "@tearleads/app-domain/document-types/calendar/calendarEventFields";
import { isDatabaseUnavailableError } from "@tearleads/client-sdk";
import { useCallback, useMemo } from "react";
import { useLog } from "../../providers/logging/LogProvider";
import { useDocument } from "../../stores/documents/DocumentsProvider";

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
    () =>
      document.rows.map(readCalendarEventFromRow).sort(compareCalendarEvents),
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
