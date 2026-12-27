import { parseIcsCalendar } from "@tearleads/app-domain/document-types/calendar/calendarIcs";
import type { FileSaver } from "@tearleads/client-sdk";
import { useCallback, useEffect, useRef, useState } from "react";
import { useFileSaver } from "../../providers/file-saver/FileSaverProvider";
import { useLog } from "../../providers/logging/LogProvider";
import { exportCalendarToIcsFile, readIcsFileText } from "./calendarIcsExport";
import type { useCalendarDocument } from "./useCalendarDocument";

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

async function runCalendarIcsImport(
  file: File,
  calendar: ReturnType<typeof useCalendarDocument>,
  logError: (message: string, error: unknown) => void,
): Promise<NoticeResult> {
  try {
    const text = await readIcsFileText(file);
    const parsed = parseIcsCalendar(text, {
      defaultTimeZone: calendar.fields.timeZone,
    });
    if (parsed.events.length === 0) {
      return {
        message:
          parsed.warnings[0] ?? "No importable events found in this file.",
        status: "notice",
        tone: "error",
      };
    }
    const { failedDrafts, imported } = await calendar.addEvents(parsed.events);
    return formatImportNotice(
      imported,
      parsed.skippedCount,
      failedDrafts.length,
      parsed.warnings,
    );
  } catch (error) {
    logError("Failed to import .ics calendar file", error);
    return {
      message:
        error instanceof Error
          ? error.message
          : "Could not import calendar file.",
      status: "notice",
      tone: "error",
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
      task: () => Promise<NoticeResult>,
    ) => {
      if (busyRef.current) return;
      busyRef.current = true;
      const opId = ++opIdRef.current;
      setTransfer({ opId, status });
      try {
        const notice = await task();
        if (mountedRef.current && opIdRef.current === opId) {
          setTransfer(notice);
        }
      } finally {
        busyRef.current = false;
      }
    },
    [],
  );

  const exportIcs = useCallback(() => {
    if (!calendar.ready) return Promise.resolve();
    return runTransfer("exporting", () =>
      runCalendarIcsExport(fileSaver, calendar, fallbackTitle, logError),
    );
  }, [calendar, fallbackTitle, fileSaver, logError, runTransfer]);

  const importIcsFile = useCallback(
    (file: File) => {
      if (!calendar.ready || !calendar.canWrite) return Promise.resolve();
      return runTransfer("importing", () =>
        runCalendarIcsImport(file, calendar, logError),
      );
    },
    [calendar, logError, runTransfer],
  );

  return { exportIcs, importIcsFile, transfer };
}
