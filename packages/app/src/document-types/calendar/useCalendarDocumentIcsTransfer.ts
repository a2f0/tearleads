import type { CalendarEventDraft } from "@tearleads/app-domain/document-types/calendar/calendarEventFields";
import {
  detectLocalIanaTimeZone,
  parseIcsCalendar,
} from "@tearleads/app-domain/document-types/calendar/calendarIcs";
import type { FileSaver } from "@tearleads/client-sdk";
import { useCallback, useEffect, useRef, useState } from "react";
import { useFileSaver } from "../../providers/file-saver/FileSaverProvider";
import { useLog } from "../../providers/logging/LogProvider";
import { exportCalendarToIcsFile, readIcsFileText } from "./calendarIcsExport";
import type { useCalendarDocument } from "./useCalendarDocument";

interface DocumentImportRetryState {
  readonly failedDrafts: ReadonlyArray<CalendarEventDraft>;
  readonly importedSoFar: number;
  readonly skippedCount: number;
  readonly warnings: ReadonlyArray<string>;
}

export type CalendarIcsTransferState =
  | { readonly status: "idle" }
  | { readonly opId: number; readonly status: "exporting" }
  | { readonly opId: number; readonly status: "importing" }
  | {
      readonly message: string;
      readonly status: "notice";
      readonly tone: "error" | "info";
    };

type NoticeResult = Extract<
  CalendarIcsTransferState,
  { readonly status: "notice" }
>;

function appendWarnings(
  summary: string,
  warnings: ReadonlyArray<string>,
): string {
  if (warnings.length === 0) return summary;
  const preview = warnings.slice(0, 2).join(" ");
  const more = warnings.length > 2 ? ` (+${warnings.length - 2} more)` : "";
  return `${summary} Note: ${preview}${more}`;
}

function formatImportNotice(
  imported: number,
  skipped: number,
  failed: number,
  warnings: ReadonlyArray<string>,
): NoticeResult {
  const parts = [`Imported ${imported} ${imported === 1 ? "event" : "events"}`];
  if (skipped > 0) parts.push(`${skipped} skipped`);
  if (failed > 0) parts.push(`${failed} failed`);
  return {
    message: appendWarnings(`${parts.join(", ")}.`, warnings),
    status: "notice",
    tone: failed > 0 ? "error" : "info",
  };
}

async function runCalendarIcsExport(
  fileSaver: FileSaver,
  calendar: ReturnType<typeof useCalendarDocument>,
  fallbackTitle: string,
  logError: (message: string, error: unknown) => void,
): Promise<NoticeResult> {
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
      status: "notice",
      tone: "info",
    };
  } catch (error) {
    logError("Failed to export calendar as .ics", error);
    return {
      message: "Could not export calendar. Please try again.",
      status: "notice",
      tone: "error",
    };
  }
}

function buildImportOutcome(params: {
  readonly failedDrafts: ReadonlyArray<CalendarEventDraft>;
  readonly imported: number;
  readonly skippedCount: number;
  readonly warnings: ReadonlyArray<string>;
}): {
  readonly nextRetry: DocumentImportRetryState | null;
  readonly notice: NoticeResult;
} {
  return {
    nextRetry:
      params.failedDrafts.length > 0
        ? {
            failedDrafts: params.failedDrafts,
            importedSoFar: params.imported,
            skippedCount: params.skippedCount,
            warnings: params.warnings,
          }
        : null,
    notice: formatImportNotice(
      params.imported,
      params.skippedCount,
      params.failedDrafts.length,
      params.warnings,
    ),
  };
}

async function runCalendarIcsImport(
  file: File,
  calendar: ReturnType<typeof useCalendarDocument>,
  logError: (message: string, error: unknown) => void,
): Promise<{
  readonly nextRetry: DocumentImportRetryState | null;
  readonly notice: NoticeResult;
}> {
  try {
    const text = await readIcsFileText(file);
    const parsed = parseIcsCalendar(text, {
      defaultTimeZone: calendar.fields.timeZone || detectLocalIanaTimeZone(),
    });
    if (parsed.events.length === 0) {
      return {
        nextRetry: null,
        notice: {
          message:
            parsed.warnings[0] ?? "No importable events found in this file.",
          status: "notice",
          tone: "error",
        },
      };
    }
    const { failedDrafts, imported } = await calendar.addEvents(parsed.events);
    return buildImportOutcome({
      failedDrafts,
      imported,
      skippedCount: parsed.skippedCount,
      warnings: parsed.warnings,
    });
  } catch (error) {
    logError("Failed to import .ics calendar file", error);
    return {
      nextRetry: null,
      notice: {
        message:
          error instanceof Error
            ? error.message
            : "Could not import calendar file.",
        status: "notice",
        tone: "error",
      },
    };
  }
}

async function runCalendarIcsRetry(
  retry: DocumentImportRetryState,
  calendar: ReturnType<typeof useCalendarDocument>,
  logError: (message: string, error: unknown) => void,
): Promise<{
  readonly nextRetry: DocumentImportRetryState | null;
  readonly notice: NoticeResult;
}> {
  try {
    const { failedDrafts, imported } = await calendar.addEvents(
      retry.failedDrafts,
    );
    return buildImportOutcome({
      failedDrafts,
      imported: retry.importedSoFar + imported,
      skippedCount: retry.skippedCount,
      warnings: retry.warnings,
    });
  } catch (error) {
    logError("Failed to retry .ics calendar import", error);
    return {
      nextRetry: retry,
      notice: {
        message:
          error instanceof Error
            ? error.message
            : "Could not retry calendar import.",
        status: "notice",
        tone: "error",
      },
    };
  }
}

export function useCalendarDocumentIcsTransfer(
  calendar: ReturnType<typeof useCalendarDocument>,
  fallbackTitle = "",
) {
  const fileSaver = useFileSaver();
  const { logError } = useLog();
  const [transfer, setTransfer] = useState<CalendarIcsTransferState>({
    status: "idle",
  });
  const [pendingRetry, setPendingRetry] =
    useState<DocumentImportRetryState | null>(null);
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
      status: "exporting" | "importing",
      task: () => Promise<{
        readonly nextRetry?: DocumentImportRetryState | null | undefined;
        readonly notice: NoticeResult;
      }>,
    ) => {
      if (busyRef.current) return;
      busyRef.current = true;
      const opId = ++opIdRef.current;
      setTransfer({ opId, status });
      try {
        const result = await task();
        if (mountedRef.current && opIdRef.current === opId) {
          setTransfer(result.notice);
          if (result.nextRetry !== undefined) {
            setPendingRetry(result.nextRetry);
          }
        }
      } finally {
        busyRef.current = false;
      }
    },
    [],
  );

  const exportIcs = useCallback(() => {
    if (!calendar.ready) return Promise.resolve();
    return runTransfer("exporting", async () => ({
      notice: await runCalendarIcsExport(
        fileSaver,
        calendar,
        fallbackTitle,
        logError,
      ),
    }));
  }, [calendar, fallbackTitle, fileSaver, logError, runTransfer]);

  const importIcsFile = useCallback(
    (file: File) => {
      if (!calendar.ready || !calendar.canWrite) return Promise.resolve();
      setPendingRetry(null);
      return runTransfer("importing", () =>
        runCalendarIcsImport(file, calendar, logError),
      );
    },
    [calendar, logError, runTransfer],
  );

  const retryFailedImport = useCallback(() => {
    if (!calendar.ready || !calendar.canWrite || !pendingRetry) {
      return Promise.resolve();
    }
    const snapshot = pendingRetry;
    return runTransfer("importing", () =>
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
