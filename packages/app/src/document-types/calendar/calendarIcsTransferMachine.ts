import type { CalendarEventDraft } from "@tearleads/app-domain/document-types/calendar/calendarEventFields";

export interface DocumentImportRetryState {
  readonly failedDrafts: ReadonlyArray<CalendarEventDraft>;
  readonly importedSoFar: number;
  readonly skippedCount: number;
  readonly warnings: ReadonlyArray<string>;
}

/**
 * Explicit state machine for calendar document `.ics` export/import/retry
 * transfers. Carrying `retry` inside the `notice` variant guarantees that
 * starting an export or a new import cleanly replaces any stale partial-import
 * retry action instead of mixing an export confirmation with a retry button.
 *
 * | state \ event | start-export (opId) | start-import (opId) | finish (opId, notice)          |
 * | ------------- | ------------------- | ------------------- | ------------------------------ |
 * | idle          | exporting(opId)     | importing(opId)     | (ignored)                      |
 * | exporting(id) | (ignored)           | (ignored)           | notice (if opId == id)         |
 * | importing(id) | (ignored)           | (ignored)           | notice + retry (if opId == id) |
 * | notice        | exporting(opId)     | importing(opId)     | (ignored)                      |
 */
export type CalendarIcsTransferState =
  | { readonly status: "idle" }
  | { readonly opId: number; readonly status: "exporting" }
  | { readonly opId: number; readonly status: "importing" }
  | {
      readonly message: string;
      readonly retry: DocumentImportRetryState | null;
      readonly status: "notice";
      readonly tone: "error" | "info";
    };

export type CalendarIcsTransferNotice = Extract<
  CalendarIcsTransferState,
  { readonly status: "notice" }
>;

export type CalendarIcsTransferEvent =
  | { readonly opId: number; readonly type: "start-export" }
  | { readonly opId: number; readonly type: "start-import" }
  | {
      readonly notice: CalendarIcsTransferNotice;
      readonly opId: number;
      readonly type: "finish";
    };

export const INITIAL_CALENDAR_ICS_TRANSFER_STATE: CalendarIcsTransferState = {
  status: "idle",
};

export function transitionCalendarIcsTransfer(
  state: CalendarIcsTransferState,
  event: CalendarIcsTransferEvent,
): CalendarIcsTransferState {
  switch (event.type) {
    case "start-export":
      return state.status === "exporting" || state.status === "importing"
        ? state
        : { opId: event.opId, status: "exporting" };
    case "start-import":
      return state.status === "exporting" || state.status === "importing"
        ? state
        : { opId: event.opId, status: "importing" };
    case "finish":
      return (state.status === "exporting" || state.status === "importing") &&
        state.opId === event.opId
        ? event.notice
        : state;
  }
}
