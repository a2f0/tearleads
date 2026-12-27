import { describe, expect, test } from "bun:test";
import { parseIcsCalendar } from "@tearleads/app-domain/document-types/calendar/calendarIcs";
import type { CalendarModalEvent } from "../model/calendarModalMachine";
import {
  type CalendarImportWriter,
  type ImportRetryState,
  performCalendarImport,
} from "./useCalendarImportController";

const THREE_EVENTS_ICS = [
  "BEGIN:VCALENDAR",
  "VERSION:2.0",
  "X-WR-CALNAME:Team",
  "BEGIN:VEVENT",
  "DTSTART;VALUE=DATE:20260701",
  "SUMMARY:Event One",
  "END:VEVENT",
  "BEGIN:VEVENT",
  "DTSTART;VALUE=DATE:20260702",
  "SUMMARY:Event Two",
  "END:VEVENT",
  "BEGIN:VEVENT",
  "DTSTART;VALUE=DATE:20260703",
  "SUMMARY:Event Three",
  "END:VEVENT",
  "END:VCALENDAR",
].join("\r\n");

describe("performCalendarImport partial failure retry", () => {
  test("preserves failed drafts on partial write failure and retries only failed events without duplicating saved ones or metadata", async () => {
    const parsedIcs = parseIcsCalendar(THREE_EVENTS_ICS);
    expect(parsedIcs.events).toHaveLength(3);

    const dispatched: CalendarModalEvent[] = [];
    let metadataCalls = 0;
    const savedTitles: string[] = [];
    let failEventTwoOnce = true;

    const writer: CalendarImportWriter = {
      addEvents: async (drafts) => {
        let imported = 0;
        const failedDrafts = [];
        for (const draft of drafts) {
          if (draft.title === "Event Two" && failEventTwoOnce) {
            failEventTwoOnce = false;
            failedDrafts.push(draft);
          } else {
            savedTitles.push(draft.title);
            imported += 1;
          }
        }
        return { failedDrafts, imported };
      },
      canWrite: true,
      ready: true,
      saveCalendarMetadata: async () => {
        metadataCalls += 1;
      },
    };

    let opSeq = 0;
    const state: {
      retry: ImportRetryState | null;
      submitError: string | null;
    } = { retry: null, submitError: null };
    const mountedRef = { current: true };
    const target = {
      containerId: "folder-1",
      documentId: null,
      keyId: "new:loc-1",
      localId: "loc-1",
    };

    // Attempt 1: 2 succeed, Event Two fails -> modal stays open, retry holds ONLY Event Two.
    await performCalendarImport({
      dispatchModal: (event) => dispatched.push(event),
      effectiveMode: "new",
      hiddenCalendarSet: new Set(),
      logError: () => {},
      mountedRef,
      newCalendarName: "Team",
      nextModalOpId: () => ++opSeq,
      onRevealCalendar: () => {},
      parsedIcs,
      retryState: state.retry,
      setRetryState: (next) => {
        state.retry = next;
      },
      setSubmitError: (msg) => {
        state.submitError = msg;
      },
      target,
      writer,
    });

    expect(metadataCalls).toBe(1);
    expect(savedTitles).toEqual(["Event One", "Event Three"]);
    expect(dispatched).toEqual([
      { opId: 1, type: "begin-save" },
      { opId: 1, type: "save-failed" },
    ]);
    expect(String(state.submitError)).toContain(
      "Imported 2 events, but 1 event failed",
    );
    const eventTwo = parsedIcs.events[1];
    if (!eventTwo) throw new Error("Expected second event");
    expect(state.retry).toEqual({
      createdNewCalendar: true,
      failedDrafts: [eventTwo],
      importedSoFar: 2,
      targetKeyId: "new:loc-1",
    });

    // Attempt 2 (Retry): does NOT re-create metadata and writes ONLY Event Two.
    await performCalendarImport({
      dispatchModal: (event) => dispatched.push(event),
      effectiveMode: "new",
      hiddenCalendarSet: new Set(),
      logError: () => {},
      mountedRef,
      newCalendarName: "Team",
      nextModalOpId: () => ++opSeq,
      onRevealCalendar: () => {},
      parsedIcs,
      retryState: state.retry,
      setRetryState: (next) => {
        state.retry = next;
      },
      setSubmitError: (msg) => {
        state.submitError = msg;
      },
      target,
      writer,
    });

    expect(metadataCalls).toBe(1);
    expect(savedTitles).toEqual(["Event One", "Event Three", "Event Two"]);
    expect(state.retry).toBeNull();
    expect(state.submitError).toBeNull();
    expect(dispatched.slice(-2)).toEqual([
      { opId: 2, type: "begin-save" },
      { opId: 2, type: "save-succeeded" },
    ]);
  });
});
