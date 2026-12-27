import { describe, expect, test } from "bun:test";
import { createEmptyCalendarEventDraft } from "@tearleads/app-domain/document-types/calendar/calendarEventFields";
import {
  INITIAL_CALENDAR_ICS_TRANSFER_STATE,
  transitionCalendarIcsTransfer,
} from "./calendarIcsTransferMachine";

describe("calendarIcsTransferMachine", () => {
  test("replaces stale partial-import retry state when an export runs and ignores stale completions", () => {
    const failedDraft = {
      ...createEmptyCalendarEventDraft("2026-07-01"),
      title: "Missed Event",
    };
    const s1 = transitionCalendarIcsTransfer(
      INITIAL_CALENDAR_ICS_TRANSFER_STATE,
      { opId: 1, type: "start-import" },
    );
    expect(s1).toEqual({ opId: 1, status: "importing" });

    // Stale completion is ignored while importing opId=1.
    expect(
      transitionCalendarIcsTransfer(s1, {
        notice: {
          message: "stale",
          retry: null,
          status: "notice",
          tone: "info",
        },
        opId: 99,
        type: "finish",
      }),
    ).toBe(s1);

    // Partial failure records retry inside the notice state.
    const s2 = transitionCalendarIcsTransfer(s1, {
      notice: {
        message: "Imported 1 event, 1 failed.",
        retry: {
          failedDrafts: [failedDraft],
          importedSoFar: 1,
          skippedCount: 0,
          warnings: [],
        },
        status: "notice",
        tone: "error",
      },
      opId: 1,
      type: "finish",
    });
    expect(s2.status).toBe("notice");
    if (s2.status === "notice") {
      expect(s2.retry?.failedDrafts).toHaveLength(1);
    }

    // Starting an export clears the stale retry notice cleanly.
    const s3 = transitionCalendarIcsTransfer(s2, {
      opId: 2,
      type: "start-export",
    });
    expect(s3).toEqual({ opId: 2, status: "exporting" });

    // Concurrent import start is ignored while exporting.
    expect(
      transitionCalendarIcsTransfer(s3, { opId: 3, type: "start-import" }),
    ).toBe(s3);

    const s4 = transitionCalendarIcsTransfer(s3, {
      notice: {
        message: "Exported 1 event to .ics.",
        retry: null,
        status: "notice",
        tone: "info",
      },
      opId: 2,
      type: "finish",
    });
    expect(s4).toEqual({
      message: "Exported 1 event to .ics.",
      retry: null,
      status: "notice",
      tone: "info",
    });
  });
});
