import { afterEach, describe, expect, test } from "bun:test";
import { CALENDAR_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/calendar/calendarDocumentDefinition";
import { parseIcsCalendar } from "@tearleads/app-domain/document-types/calendar/calendarIcs";
import type {
  CalendarSourceRow,
  DocumentSnapshot,
  DocumentStore,
} from "@tearleads/client-sdk";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { useEffect } from "react";
import { useCalendarDocument } from "../../../document-types/calendar/useCalendarDocument";
import { LogProvider } from "../../../providers/logging/LogProvider";
import { createHistoricalDocumentStore } from "../../../stores/document-history/historicalDocumentStore";
import { DocumentContext } from "../../../stores/documents/DocumentsProvider";
import type { CalendarModalEvent } from "../model/calendarModalMachine";
import {
  type CalendarImportWriter,
  type ImportRetryState,
  performCalendarImport,
} from "./calendarImportRunner";
import { useCalendarImportController } from "./useCalendarImportController";

afterEach(cleanup);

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

function makeCalendarSource(localId: string, name: string): CalendarSourceRow {
  return {
    canWrite: true,
    color: "blue",
    containerId: "folder-1",
    containerName: "Work",
    description: null,
    documentId: `doc-${localId}`,
    linkedContainerCount: 1,
    localId,
    organizationId: "org-1",
    timeZone: "UTC",
    title: name,
    updatedAt: "2026-06-01T00:00:00.000Z",
  };
}

function makeFakeDocumentStore(addRow: DocumentStore["addRow"]): DocumentStore {
  const snapshot: DocumentSnapshot = {
    attachments: [],
    attachmentStatusBySlotId: {},
    attachmentStorageKeyBySlotId: {},
    canAttach: true,
    canWrite: true,
    currentAuthorId: "author-1",
    documentId: "doc-1",
    documentKind: CALENDAR_DOCUMENT_KIND,
    effectiveAccessLevel: "write",
    fieldValidationIssues: [],
    icon: null,
    ready: true,
    rows: [],
    structuredFields: {},
    syncing: false,
    text: "",
    title: "Team",
    versionVector: "{}",
  };
  return {
    ...createHistoricalDocumentStore(snapshot).store,
    addRow,
  };
}

describe("performCalendarImport partial failure retry", () => {
  test("preserves failed drafts on partial failure, persists renamed calendar on retry, and does not duplicate saved events", async () => {
    const parsedIcs = parseIcsCalendar(THREE_EVENTS_ICS);
    expect(parsedIcs.events).toHaveLength(3);

    const dispatched: CalendarModalEvent[] = [];
    const metadataPatches: Array<Record<string, string>> = [];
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
      saveCalendarMetadata: async (patch) => {
        metadataPatches.push(patch);
        return true;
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

    expect(metadataPatches).toHaveLength(1);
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
      createdCalendarName: "Team",
      createdNewCalendar: true,
      failedDrafts: [eventTwo],
      importedSoFar: 2,
      targetLocalId: "loc-1",
    });

    // Attempt 2 (Retry after renaming calendar): patches calendarName and writes ONLY Event Two.
    await performCalendarImport({
      dispatchModal: (event) => dispatched.push(event),
      effectiveMode: "new",
      hiddenCalendarSet: new Set(),
      logError: () => {},
      mountedRef,
      newCalendarName: "Team Renamed",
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

    expect(metadataPatches).toHaveLength(2);
    expect(metadataPatches[1]).toEqual({ calendarName: "Team Renamed" });
    expect(savedTitles).toEqual(["Event One", "Event Three", "Event Two"]);
    expect(state.retry).toBeNull();
    expect(state.submitError).toBeNull();
    expect(dispatched.slice(-2)).toEqual([
      { opId: 2, type: "begin-save" },
      { opId: 2, type: "save-succeeded" },
    ]);
  });

  test("refused calendar metadata write does not mark calendar created or advance events", async () => {
    const parsedIcs = parseIcsCalendar(THREE_EVENTS_ICS);
    let addEventsCalls = 0;
    let saveMetadataAttempts = 0;
    const state: {
      retry: ImportRetryState | null;
      submitError: string | null;
    } = { retry: null, submitError: null };
    const writer: CalendarImportWriter = {
      addEvents: async (drafts) => {
        addEventsCalls += 1;
        return { failedDrafts: [], imported: drafts.length };
      },
      canWrite: true,
      ready: true,
      saveCalendarMetadata: async () => {
        saveMetadataAttempts += 1;
        return saveMetadataAttempts > 1;
      },
    };
    const common = {
      dispatchModal: () => {},
      effectiveMode: "new" as const,
      hiddenCalendarSet: new Set<string>(),
      logError: () => {},
      mountedRef: { current: true },
      newCalendarName: "Team",
      nextModalOpId: () => 1,
      onRevealCalendar: () => {},
      parsedIcs,
      setRetryState: (next: ImportRetryState | null) => {
        state.retry = next;
      },
      setSubmitError: (msg: string | null) => {
        state.submitError = msg;
      },
      target: {
        containerId: "folder-1",
        documentId: null,
        keyId: "new:loc-2",
        localId: "loc-2",
      },
      writer,
    };

    await performCalendarImport({ ...common, retryState: state.retry });
    expect(addEventsCalls).toBe(0);
    expect(state.retry).toBeNull();
    expect(String(state.submitError)).toContain("Could not save calendar");

    // Retry saves metadata once it succeeds and imports all 3 events.
    await performCalendarImport({ ...common, retryState: state.retry });
    expect(saveMetadataAttempts).toBe(2);
    expect(addEventsCalls).toBe(1);
    expect(state.submitError).toBeNull();
  });
});

describe("useCalendarDocument null addRow refusal", () => {
  test("treats null addRow return as a failed event rather than imported", async () => {
    const parsedIcs = parseIcsCalendar(THREE_EVENTS_ICS);
    const results: {
      addEventResult?: boolean;
      batch?: { readonly failedCount: number; readonly imported: number };
    } = {};
    let callIndex = 0;
    const store = makeFakeDocumentStore(async () => {
      callIndex += 1;
      return callIndex === 2 || callIndex === 4 ? null : `row-${callIndex}`;
    });

    function Probe() {
      const calendar = useCalendarDocument();
      return (
        <button
          onClick={() => {
            void calendar.addEvents(parsedIcs.events).then((batch) => {
              results.batch = {
                failedCount: batch.failedDrafts.length,
                imported: batch.imported,
              };
            });
            const first = parsedIcs.events[0];
            if (first) {
              void calendar.addEvent(first).then((ok) => {
                results.addEventResult = ok;
              });
            }
          }}
          type="button"
        >
          Run
        </button>
      );
    }

    const view = render(
      <LogProvider>
        <DocumentContext.Provider value={store}>
          <Probe />
        </DocumentContext.Provider>
      </LogProvider>,
    );
    fireEvent.click(view.getByRole("button", { name: "Run" }));
    await waitFor(() => {
      expect(results.batch).toEqual({ failedCount: 1, imported: 2 });
      expect(results.addEventResult).toBe(false);
    });
  });
});

describe("useCalendarImportController retry persistence", () => {
  test("preserves retry progress across same-mode click, switching calendars and back, and re-picking the same file", async () => {
    const savedByCal: Record<string, string[]> = { "cal-1": [], "cal-2": [] };
    let failTwoOnCal1 = true;
    let opSeq = 0;
    const folderOptions = [{ icon: null, id: "folder-1", label: "Work" }];
    const hiddenCalendarSet = new Set<string>();
    const writableCalendars = [
      makeCalendarSource("cal-1", "Cal One"),
      makeCalendarSource("cal-2", "Cal Two"),
    ];

    function ControllerHarness() {
      const state = useCalendarImportController({
        defaultFolderId: "folder-1",
        dispatchModal: () => {},
        folderOptions,
        hiddenCalendarSet,
        nextModalOpId: () => ++opSeq,
        onRevealCalendar: () => {},
        phase: { status: "form" },
        writableCalendars,
      });
      const { handleWriterChange, providerTarget } = state;
      const targetKeyId = providerTarget?.keyId ?? null;
      const targetLocalId = providerTarget?.localId ?? null;
      useEffect(() => {
        if (!targetKeyId || !targetLocalId) return;
        handleWriterChange(targetKeyId, {
          addEvents: async (drafts) => {
            let imported = 0;
            const failedDrafts = [];
            for (const draft of drafts) {
              if (
                targetLocalId === "cal-1" &&
                draft.title === "Event Two" &&
                failTwoOnCal1
              ) {
                failTwoOnCal1 = false;
                failedDrafts.push(draft);
              } else {
                savedByCal[targetLocalId]?.push(draft.title);
                imported += 1;
              }
            }
            return { failedDrafts, imported };
          },
          canWrite: true,
          ready: true,
          saveCalendarMetadata: async () => true,
        });
      }, [handleWriterChange, targetKeyId, targetLocalId]);

      return (
        <form onSubmit={(event) => void state.submit(event)}>
          <output data-testid="retry-count">{state.pendingRetryCount}</output>
          <button
            onClick={() =>
              void state.pickFile(
                new File([THREE_EVENTS_ICS], "team.ics", {
                  type: "text/calendar",
                }),
              )
            }
            type="button"
          >
            Pick File
          </button>
          <button onClick={() => state.setMode("existing")} type="button">
            Same Mode
          </button>
          <button onClick={() => state.setSelectedCalId("cal-2")} type="button">
            Select Cal 2
          </button>
          <button onClick={() => state.setSelectedCalId("cal-1")} type="button">
            Select Cal 1
          </button>
          <button disabled={!state.canSubmit} type="submit">
            Submit
          </button>
        </form>
      );
    }

    const view = render(
      <LogProvider>
        <ControllerHarness />
      </LogProvider>,
    );

    fireEvent.click(view.getByRole("button", { name: "Pick File" }));
    await waitFor(() =>
      expect(
        view.getByRole("button", { name: "Submit" }).hasAttribute("disabled"),
      ).toBe(false),
    );

    // Attempt 1 on cal-1 fails Event Two -> retry count becomes 1.
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: "Submit" }));
    });
    await waitFor(() =>
      expect(view.getByTestId("retry-count").textContent).toBe("1"),
    );

    // Same-mode click keeps retry count at 1.
    fireEvent.click(view.getByRole("button", { name: "Same Mode" }));
    expect(view.getByTestId("retry-count").textContent).toBe("1");

    // Switching to cal-2 shows 0 pending retries; switching back to cal-1 restores 1!
    fireEvent.click(view.getByRole("button", { name: "Select Cal 2" }));
    expect(view.getByTestId("retry-count").textContent).toBe("0");
    fireEvent.click(view.getByRole("button", { name: "Select Cal 1" }));
    expect(view.getByTestId("retry-count").textContent).toBe("1");

    // Re-picking the exact same file keeps retry count at 1.
    fireEvent.click(view.getByRole("button", { name: "Pick File" }));
    await waitFor(() =>
      expect(view.getByTestId("retry-count").textContent).toBe("1"),
    );

    // Retry submits ONLY Event Two without duplicating Event One or Event Three.
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: "Submit" }));
    });
    await waitFor(() =>
      expect(view.getByTestId("retry-count").textContent).toBe("0"),
    );
    expect(savedByCal["cal-1"]).toEqual([
      "Event One",
      "Event Three",
      "Event Two",
    ]);
  });
});
