import type { CalendarEventDraft } from "@tearleads/app-domain/document-types/calendar/calendarEventFields";
import type { ParsedIcsCalendar } from "@tearleads/app-domain/document-types/calendar/calendarIcs";
import { isDatabaseUnavailableError } from "@tearleads/client-sdk";
import type { Dispatch, RefObject } from "react";
import type { CalendarEventBatchResult } from "../../../document-types/calendar/useCalendarDocument";
import type { CalendarModalEvent } from "../model/calendarModalMachine";
import type { ImportDestinationMode } from "./CalendarImportFormParts";

export interface CalendarImportWriter {
  readonly addEvents: (
    drafts: ReadonlyArray<CalendarEventDraft>,
  ) => Promise<CalendarEventBatchResult>;
  readonly canWrite: boolean;
  readonly ready: boolean;
  readonly saveCalendarMetadata: (
    patch: Record<string, string>,
  ) => Promise<boolean>;
}

export interface ImportRetryState {
  readonly createdCalendarName: string | null;
  readonly createdNewCalendar: boolean;
  readonly failedDrafts: ReadonlyArray<CalendarEventDraft>;
  readonly importedSoFar: number;
  readonly targetLocalId: string;
}

export interface ImportProviderTarget {
  readonly containerId: string;
  readonly documentId: string | null;
  readonly keyId: string;
  readonly localId: string;
}

export function buildImportProgressKey(
  fileRawText: string,
  targetLocalId: string,
): string {
  return `${targetLocalId}::${fileRawText}`;
}

function formatPartialFailureMessage(
  importedTotal: number,
  failedCount: number,
): string {
  const failedLabel = failedCount === 1 ? "1 event" : `${failedCount} events`;
  if (importedTotal === 0) {
    return `Could not import ${failedLabel}. Click Retry to try again.`;
  }
  const importedLabel =
    importedTotal === 1 ? "1 event" : `${importedTotal} events`;
  return `Imported ${importedLabel}, but ${failedLabel} failed. Click Retry to import the remaining ${failedLabel}.`;
}

async function syncNewCalendarMetadata(params: {
  readonly createdCalendarName: string | null;
  readonly createdNewCalendar: boolean;
  readonly defaultTimeZone: string;
  readonly effectiveMode: ImportDestinationMode;
  readonly newCalendarName: string;
  readonly parsedIcs: ParsedIcsCalendar;
  readonly writer: CalendarImportWriter;
}): Promise<{
  readonly createdCalendarName: string | null;
  readonly createdNewCalendar: boolean;
}> {
  const trimmedName = params.newCalendarName.trim();
  if (params.effectiveMode !== "new") {
    return {
      createdCalendarName: params.createdCalendarName,
      createdNewCalendar: params.createdNewCalendar,
    };
  }
  if (!params.createdNewCalendar) {
    const saved = await params.writer.saveCalendarMetadata({
      calendarName: trimmedName,
      color: "blue",
      description: params.parsedIcs.description,
      timeZone: params.parsedIcs.timeZone || params.defaultTimeZone,
    });
    if (!saved) {
      throw new Error(
        "Could not save calendar settings. Check write permissions and try again.",
      );
    }
    return { createdCalendarName: trimmedName, createdNewCalendar: true };
  }
  if (trimmedName.length > 0 && trimmedName !== params.createdCalendarName) {
    const saved = await params.writer.saveCalendarMetadata({
      calendarName: trimmedName,
    });
    if (!saved) {
      throw new Error(
        "Could not update calendar name. Check write permissions and try again.",
      );
    }
    return { createdCalendarName: trimmedName, createdNewCalendar: true };
  }
  return {
    createdCalendarName: params.createdCalendarName,
    createdNewCalendar: true,
  };
}

async function runImportAttempt(params: {
  readonly defaultTimeZone: string;
  readonly effectiveMode: ImportDestinationMode;
  readonly hiddenCalendarSet: ReadonlySet<string>;
  readonly newCalendarName: string;
  readonly onRevealCalendar: (localId: string) => void;
  readonly parsedIcs: ParsedIcsCalendar;
  readonly retryState: ImportRetryState | null;
  readonly target: ImportProviderTarget;
  readonly writer: CalendarImportWriter;
}): Promise<
  | { readonly ok: true }
  | {
      readonly message: string;
      readonly nextRetry: ImportRetryState;
      readonly ok: false;
    }
> {
  const activeRetry =
    params.retryState?.targetLocalId === params.target.localId
      ? params.retryState
      : null;
  const metadata = await syncNewCalendarMetadata({
    createdCalendarName: activeRetry?.createdCalendarName ?? null,
    createdNewCalendar: activeRetry?.createdNewCalendar ?? false,
    defaultTimeZone: params.defaultTimeZone,
    effectiveMode: params.effectiveMode,
    newCalendarName: params.newCalendarName,
    parsedIcs: params.parsedIcs,
    writer: params.writer,
  });

  const draftsToWrite = activeRetry?.failedDrafts ?? params.parsedIcs.events;
  const { failedDrafts, imported } =
    await params.writer.addEvents(draftsToWrite);
  const importedSoFar = (activeRetry?.importedSoFar ?? 0) + imported;

  if (
    imported > 0 &&
    params.effectiveMode === "existing" &&
    params.hiddenCalendarSet.has(params.target.localId)
  ) {
    params.onRevealCalendar(params.target.localId);
  }
  if (failedDrafts.length > 0) {
    return {
      message: formatPartialFailureMessage(importedSoFar, failedDrafts.length),
      nextRetry: {
        createdCalendarName: metadata.createdCalendarName,
        createdNewCalendar: metadata.createdNewCalendar,
        failedDrafts,
        importedSoFar,
        targetLocalId: params.target.localId,
      },
      ok: false,
    };
  }
  return { ok: true };
}

export async function performCalendarImport(params: {
  readonly defaultTimeZone?: string | undefined;
  readonly dispatchModal: Dispatch<CalendarModalEvent>;
  readonly effectiveMode: ImportDestinationMode;
  readonly hiddenCalendarSet: ReadonlySet<string>;
  readonly logError: (message: string, error: unknown) => void;
  readonly mountedRef: RefObject<boolean>;
  readonly newCalendarName: string;
  readonly nextModalOpId: () => number;
  readonly onRevealCalendar: (localId: string) => void;
  readonly parsedIcs: ParsedIcsCalendar;
  readonly retryState: ImportRetryState | null;
  readonly setRetryState: (next: ImportRetryState | null) => void;
  readonly setSubmitError: (message: string | null) => void;
  readonly target: ImportProviderTarget;
  readonly writer: CalendarImportWriter;
}): Promise<void> {
  const opId = params.nextModalOpId();
  params.dispatchModal({ opId, type: "begin-save" });
  params.setSubmitError(null);
  try {
    const outcome = await runImportAttempt({
      ...params,
      defaultTimeZone: params.defaultTimeZone ?? "",
    });
    if (outcome.ok) {
      if (params.mountedRef.current) params.setRetryState(null);
      params.dispatchModal({ opId, type: "save-succeeded" });
      return;
    }
    params.dispatchModal({ opId, type: "save-failed" });
    if (params.mountedRef.current) {
      params.setRetryState(outcome.nextRetry);
      params.setSubmitError(outcome.message);
    }
  } catch (error) {
    if (!isDatabaseUnavailableError(error)) {
      params.logError("Calendar: failed to import .ics events.", error);
    }
    params.dispatchModal({ opId, type: "save-failed" });
    if (params.mountedRef.current) {
      params.setSubmitError(
        error instanceof Error
          ? error.message
          : "Could not import calendar events. Please try again.",
      );
    }
  }
}
