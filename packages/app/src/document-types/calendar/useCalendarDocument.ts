import {
  CALENDAR_DOCUMENT_KIND,
  type CalendarDocumentFields,
  readCalendarFieldValues,
} from "@tearleads/app-domain/document-types/calendar/calendarDocumentDefinition";
import {
  type CalendarEventDraft,
  type CalendarEventRecord,
  calendarEventDraftToRowFields,
  compareCalendarEvents,
  diffCalendarEventRowFields,
  readCalendarEventFromRow,
  validateCalendarEventDraft,
} from "@tearleads/app-domain/document-types/calendar/calendarEventFields";
import {
  mergeConcurrentExdates,
  withExcludedOccurrenceDate,
} from "@tearleads/app-domain/document-types/calendar/calendarEventOverrides";
import {
  type DocumentRow,
  isDatabaseUnavailableError,
  isValidIsoCalendarDate,
} from "@tearleads/client-sdk";
import { type RefObject, useCallback, useMemo, useRef } from "react";
import { useLog } from "../../providers/logging/LogProvider";
import { useDocument } from "../../stores/documents/DocumentsProvider";
import { useDocumentRowWriters } from "../../stores/documents/useDocumentRowWriters";

export interface CalendarEventBatchResult {
  readonly failedDrafts: ReadonlyArray<CalendarEventDraft>;
  readonly imported: number;
}

export interface CalendarOccurrenceOverrideResult {
  readonly ok: boolean;
  readonly overrideRowId: string | null;
}

async function writeCalendarEventRow(params: {
  readonly addRow: (fields: Record<string, string>) => Promise<string | null>;
  readonly canWrite: boolean;
  readonly draft: CalendarEventDraft;
  readonly logContext: string;
  readonly logError: (message: string, cause?: unknown) => void;
}): Promise<boolean> {
  if (!params.canWrite) return false;
  try {
    const rowId = await params.addRow(
      calendarEventDraftToRowFields(params.draft),
    );
    return rowId !== null;
  } catch (error) {
    if (!isDatabaseUnavailableError(error)) {
      params.logError(params.logContext, error);
    }
    return false;
  }
}

async function addCalendarEventBatch(
  canWrite: boolean,
  drafts: ReadonlyArray<CalendarEventDraft>,
  writeOne: (draft: CalendarEventDraft) => Promise<boolean>,
): Promise<CalendarEventBatchResult> {
  if (!canWrite) return { failedDrafts: drafts, imported: 0 };
  let imported = 0;
  const failedDrafts: CalendarEventDraft[] = [];
  for (const draft of drafts) {
    if (await writeOne(draft)) imported += 1;
    else failedDrafts.push(draft);
  }
  return { failedDrafts, imported };
}

function useCalendarEventAdders(
  addRow: (fields: Record<string, string>) => Promise<string | null>,
  canWrite: boolean,
  logError: (message: string, cause?: unknown) => void,
) {
  const addEvent = useCallback(
    (draft: CalendarEventDraft) =>
      writeCalendarEventRow({
        addRow,
        canWrite,
        draft,
        logContext: "Failed to add calendar event",
        logError,
      }),
    [addRow, canWrite, logError],
  );

  const addEvents = useCallback(
    (drafts: ReadonlyArray<CalendarEventDraft>) =>
      addCalendarEventBatch(canWrite, drafts, (draft) =>
        writeCalendarEventRow({
          addRow,
          canWrite,
          draft,
          logContext: "Failed to import calendar event",
          logError,
        }),
      ),
    [addRow, canWrite, logError],
  );

  return { addEvent, addEvents };
}

async function upsertOccurrenceOverrideRow(params: {
  readonly addRow: (fields: Record<string, string>) => Promise<string | null>;
  readonly existingId: string | null;
  readonly logError: (message: string, cause?: unknown) => void;
  readonly runWrite: (
    action: () => Promise<unknown>,
    context: string,
  ) => Promise<boolean>;
  readonly standalone: CalendarEventDraft;
  readonly updateRowFields: (
    id: string,
    patch: Record<string, string>,
  ) => Promise<void>;
}): Promise<string | null> {
  const fields = calendarEventDraftToRowFields(params.standalone);
  if (params.existingId !== null) {
    const existingId = params.existingId;
    const saved = await params.runWrite(
      () => params.updateRowFields(existingId, fields),
      "Failed to update calendar occurrence override",
    );
    return saved ? existingId : null;
  }
  try {
    return await params.addRow(fields);
  } catch (error) {
    if (!isDatabaseUnavailableError(error)) {
      params.logError("Failed to create calendar occurrence override", error);
    }
    return null;
  }
}

interface CalendarOccurrenceMutationsParams {
  readonly addRow: (fields: Record<string, string>) => Promise<string | null>;
  readonly canWrite: boolean;
  readonly eventsRef: RefObject<ReadonlyArray<CalendarEventRecord>>;
  readonly logError: (message: string, cause?: unknown) => void;
  readonly runWrite: (
    action: () => Promise<unknown>,
    context: string,
  ) => Promise<boolean>;
  readonly updateRowFields: (
    id: string,
    patch: Record<string, string>,
  ) => Promise<void>;
}

function useCalendarOccurrenceMutations({
  addRow,
  canWrite,
  eventsRef,
  logError,
  runWrite,
  updateRowFields,
}: CalendarOccurrenceMutationsParams) {
  const excludeEventOccurrence = useCallback(
    async (seriesId: string, occurrenceDate: string) => {
      if (!canWrite || !isValidIsoCalendarDate(occurrenceDate)) return false;
      const liveSeries = eventsRef.current.find((item) => item.id === seriesId);
      if (!liveSeries || liveSeries.repeat === "") return false;
      const next = withExcludedOccurrenceDate(liveSeries, occurrenceDate);
      const patch = diffCalendarEventRowFields(liveSeries, next);
      if (Object.keys(patch).length === 0) return true;
      return runWrite(
        () => updateRowFields(seriesId, patch),
        "Failed to exclude calendar event occurrence",
      );
    },
    [canWrite, eventsRef, runWrite, updateRowFields],
  );

  const overrideEventOccurrence = useCallback(
    async (input: {
      readonly existingOverrideRowId?: string | null | undefined;
      readonly occurrenceDate: string;
      readonly overrideDraft: CalendarEventDraft;
      readonly seriesId: string;
    }): Promise<CalendarOccurrenceOverrideResult> => {
      const existingId = input.existingOverrideRowId ?? null;
      const liveSeries = eventsRef.current.find(
        (item) => item.id === input.seriesId,
      );
      const standalone: CalendarEventDraft = {
        ...input.overrideDraft,
        exdates: [],
        repeat: "",
        repeatInterval: 1,
        repeatUntil: "",
      };
      if (
        !canWrite ||
        !liveSeries ||
        liveSeries.repeat === "" ||
        !isValidIsoCalendarDate(input.occurrenceDate) ||
        validateCalendarEventDraft(standalone) !== null
      ) {
        return { ok: false, overrideRowId: existingId };
      }
      const overrideRowId = await upsertOccurrenceOverrideRow({
        addRow,
        existingId,
        logError,
        runWrite,
        standalone,
        updateRowFields,
      });
      if (overrideRowId === null) {
        return { ok: false, overrideRowId: existingId };
      }
      const excluded = await excludeEventOccurrence(
        input.seriesId,
        input.occurrenceDate,
      );
      return { ok: excluded, overrideRowId };
    },
    [
      addRow,
      canWrite,
      eventsRef,
      excludeEventOccurrence,
      logError,
      runWrite,
      updateRowFields,
    ],
  );

  return { excludeEventOccurrence, overrideEventOccurrence };
}

function useCalendarRowUpdateAndDelete(params: {
  readonly eventsRef: RefObject<ReadonlyArray<CalendarEventRecord>>;
  readonly removeRow: (id: string) => Promise<void>;
  readonly runWrite: (
    action: () => Promise<unknown>,
    context: string,
  ) => Promise<boolean>;
  readonly updateRowFields: (
    id: string,
    patch: Record<string, string>,
  ) => Promise<void>;
}) {
  const { eventsRef, removeRow, runWrite, updateRowFields } = params;
  const updateEvent = useCallback(
    (id: string, previous: CalendarEventDraft, next: CalendarEventDraft) => {
      const patch = computeMergedEventUpdatePatch(
        eventsRef.current,
        id,
        previous,
        next,
      );
      return Object.keys(patch).length === 0
        ? Promise.resolve(true)
        : runWrite(
            () => updateRowFields(id, patch),
            "Failed to update calendar event",
          );
    },
    [eventsRef, runWrite, updateRowFields],
  );

  const removeEvent = useCallback(
    (id: string) =>
      runWrite(() => removeRow(id), "Failed to delete calendar event"),
    [removeRow, runWrite],
  );

  return { removeEvent, updateEvent };
}

function computeMergedEventUpdatePatch(
  liveEvents: ReadonlyArray<CalendarEventRecord>,
  id: string,
  previous: CalendarEventDraft,
  next: CalendarEventDraft,
): Record<string, string> {
  const liveEvent = liveEvents.find((entry) => entry.id === id);
  if (!liveEvent || next.repeat === "") {
    return diffCalendarEventRowFields(previous, next);
  }
  return diffCalendarEventRowFields(
    { ...previous, exdates: liveEvent.exdates },
    {
      ...next,
      exdates: mergeConcurrentExdates(
        previous.exdates,
        next.exdates,
        liveEvent.exdates,
      ),
    },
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
    () =>
      document.rows.map(readCalendarEventFromRow).sort(compareCalendarEvents),
    [document.rows],
  );
  const rowById = useMemo<ReadonlyMap<string, DocumentRow>>(
    () => new Map(document.rows.map((row) => [row.id, row])),
    [document.rows],
  );
  const resolveRowWriter = useDocumentRowWriters(document.rows.length > 0);
  const eventsRef = useRef<ReadonlyArray<CalendarEventRecord>>(events);
  eventsRef.current = events;

  const runWrite = useCallback(
    async (action: () => Promise<unknown>, context: string) => {
      if (!canWrite) return false;
      try {
        await action();
        return true;
      } catch (error) {
        if (!isDatabaseUnavailableError(error)) logError(context, error);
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

  const { addEvent, addEvents } = useCalendarEventAdders(
    addRow,
    canWrite,
    logError,
  );
  const { excludeEventOccurrence, overrideEventOccurrence } =
    useCalendarOccurrenceMutations({
      addRow,
      canWrite,
      eventsRef,
      logError,
      runWrite,
      updateRowFields,
    });
  const { removeEvent, updateEvent } = useCalendarRowUpdateAndDelete({
    eventsRef,
    removeRow,
    runWrite,
    updateRowFields,
  });

  return {
    addEvent,
    addEvents,
    canWrite,
    currentAuthorId: document.currentAuthorId,
    events,
    excludeEventOccurrence,
    fields,
    overrideEventOccurrence,
    ready: document.ready,
    removeEvent,
    resolveRowWriter,
    rowById,
    setCalendarFields,
    updateEvent,
  };
}
