import type { CalendarEventDraft } from "@tearleads/app-domain/document-types/calendar/calendarEventFields";
import {
  detectLocalIanaTimeZone,
  parseIcsCalendar,
} from "@tearleads/app-domain/document-types/calendar/calendarIcs";
import type { FileSaver } from "@tearleads/client-sdk";
import { useCallback, useEffect, useReducer, useRef } from "react";
import { useFileSaver } from "../../providers/file-saver/FileSaverProvider";
import { useLog } from "../../providers/logging/LogProvider";
import { exportCalendarToIcsFile, readIcsFileText } from "./calendarIcsExport";
import {
  type CalendarIcsTransferNotice,
  type DocumentImportRetryState,
  INITIAL_CALENDAR_ICS_TRANSFER_STATE,
  transitionCalendarIcsTransfer,
} from "./calendarIcsTransferMachine";
import type { useCalendarDocument } from "./useCalendarDocument";

function appendWarnings(
  summary: string,
  warnings: ReadonlyArray<string>,
): string {
  if (warnings.length === 0) return summary;
  const preview = warnings.slice(0, 2).join(" ");
  const more = warnings.length > 2 ? ` (+${warnings.length - 2} more)` : "";
  return `${summary} Note: ${preview}${more}`;
}

function buildImportNotice(params: {
  readonly failedDrafts: ReadonlyArray<CalendarEventDraft>;
  readonly imported: number;
  readonly skippedCount: number;
  readonly warnings: ReadonlyArray<string>;
}): CalendarIcsTransferNotice {
  const { failedDrafts, imported, skippedCount, warnings } = params;
  const parts = [`Imported ${imported} ${imported === 1 ? "event" : "events"}`];
  if (skippedCount > 0) parts.push(`${skippedCount} skipped`);
  if (failedDrafts.length > 0) parts.push(`${failedDrafts.length} failed`);
  return {
    message: appendWarnings(`${parts.join(", ")}.`, warnings),
    retry:
      failedDrafts.length > 0
        ? { failedDrafts, importedSoFar: imported, skippedCount, warnings }
        : null,
    status: "notice",
    tone: failedDrafts.length > 0 ? "error" : "info",
  };
}

function makeErrorNotice(
  error: unknown,
  fallback: string,
  retry: DocumentImportRetryState | null,
): CalendarIcsTransferNotice {
  return {
    message: error instanceof Error ? error.message : fallback,
    retry,
    status: "notice",
    tone: "error",
  };
}

async function runCalendarIcsExport(
  fileSaver: FileSaver,
  calendar: ReturnType<typeof useCalendarDocument>,
  fallbackTitle: string,
  logError: (message: string, error: unknown) => void,
): Promise<CalendarIcsTransferNotice> {
  try {
    const { warnings } = await exportCalendarToIcsFile(fileSaver, {
      calendarName: calendar.fields.calendarName || fallbackTitle,
      description: calendar.fields.description,
      events: calendar.events,
      timeZone: calendar.fields.timeZone,
    });
    const count = calendar.events.length;
    const summary = `Exported ${count} ${count === 1 ? "event" : "events"} to .ics.`;
    return {
      message: appendWarnings(summary, warnings),
      retry: null,
      status: "notice",
      tone: "info",
    };
  } catch (error) {
    logError("Failed to export calendar as .ics", error);
    return {
      message: "Could not export calendar. Please try again.",
      retry: null,
      status: "notice",
      tone: "error",
    };
  }
}

async function runCalendarIcsImport(
  file: File,
  calendar: ReturnType<typeof useCalendarDocument>,
  logError: (message: string, error: unknown) => void,
): Promise<CalendarIcsTransferNotice> {
  try {
    const text = await readIcsFileText(file);
    const parsed = parseIcsCalendar(text, {
      defaultTimeZone: calendar.fields.timeZone || detectLocalIanaTimeZone(),
    });
    if (parsed.events.length === 0) {
      return {
        message:
          parsed.warnings[0] ?? "No importable events found in this file.",
        retry: null,
        status: "notice",
        tone: "error",
      };
    }
    const { failedDrafts, imported } = await calendar.addEvents(parsed.events);
    return buildImportNotice({
      failedDrafts,
      imported,
      skippedCount: parsed.skippedCount,
      warnings: parsed.warnings,
    });
  } catch (error) {
    logError("Failed to import .ics calendar file", error);
    return makeErrorNotice(error, "Could not import calendar file.", null);
  }
}

async function runCalendarIcsRetry(
  retry: DocumentImportRetryState,
  calendar: ReturnType<typeof useCalendarDocument>,
  logError: (message: string, error: unknown) => void,
): Promise<CalendarIcsTransferNotice> {
  try {
    const { failedDrafts, imported } = await calendar.addEvents(
      retry.failedDrafts,
    );
    return buildImportNotice({
      failedDrafts,
      imported: retry.importedSoFar + imported,
      skippedCount: retry.skippedCount,
      warnings: retry.warnings,
    });
  } catch (error) {
    logError("Failed to retry .ics calendar import", error);
    return makeErrorNotice(error, "Could not retry calendar import.", retry);
  }
}

export function useCalendarDocumentIcsTransfer(
  calendar: ReturnType<typeof useCalendarDocument>,
  fallbackTitle = "",
) {
  const fileSaver = useFileSaver();
  const { logError } = useLog();
  const [transfer, dispatch] = useReducer(
    transitionCalendarIcsTransfer,
    INITIAL_CALENDAR_ICS_TRANSFER_STATE,
  );
  const opIdRef = useRef(0);
  const busyRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const runTransfer = useCallback(
    async (
      eventType: "start-export" | "start-import",
      task: () => Promise<CalendarIcsTransferNotice>,
    ) => {
      if (busyRef.current) return;
      busyRef.current = true;
      const opId = ++opIdRef.current;
      dispatch({ opId, type: eventType });
      try {
        const notice = await task();
        if (mountedRef.current) {
          dispatch({ notice, opId, type: "finish" });
        }
      } finally {
        busyRef.current = false;
      }
    },
    [],
  );

  const exportIcs = useCallback(() => {
    if (!calendar.ready) return Promise.resolve();
    return runTransfer("start-export", () =>
      runCalendarIcsExport(fileSaver, calendar, fallbackTitle, logError),
    );
  }, [calendar, fallbackTitle, fileSaver, logError, runTransfer]);

  const importIcsFile = useCallback(
    (file: File) => {
      if (!calendar.ready || !calendar.canWrite) return Promise.resolve();
      return runTransfer("start-import", () =>
        runCalendarIcsImport(file, calendar, logError),
      );
    },
    [calendar, logError, runTransfer],
  );

  const pendingRetry = transfer.status === "notice" ? transfer.retry : null;
  const retryFailedImport = useCallback(() => {
    if (!calendar.ready || !calendar.canWrite || !pendingRetry) {
      return Promise.resolve();
    }
    const snapshot = pendingRetry;
    return runTransfer("start-import", () =>
      runCalendarIcsRetry(snapshot, calendar, logError),
    );
  }, [calendar, logError, pendingRetry, runTransfer]);

  return {
    exportIcs,
    importIcsFile,
    pendingRetryCount: pendingRetry?.failedDrafts.length ?? 0,
    retryFailedImport,
    transfer,
  };
}
