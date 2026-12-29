import { afterEach, describe, expect, test } from "bun:test";
import { CALENDAR_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/calendar/calendarDocumentDefinition";
import {
  type CalendarEventDraft,
  type CalendarEventRecord,
  calendarEventDraftToRowFields,
} from "@tearleads/app-domain/document-types/calendar/calendarEventFields";
import type { DocumentRow, DocumentSnapshot } from "@tearleads/client-sdk";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { useRef } from "react";
import { useCalendarDocument } from "../../../document-types/calendar/useCalendarDocument";
import { LogProvider } from "../../../providers/logging/LogProvider";
import { createHistoricalDocumentStore } from "../../../stores/document-history/historicalDocumentStore";
import { DocumentContext } from "../../../stores/documents/DocumentsProvider";
import { CalendarRecurringDeleteDialog } from "./CalendarRecurringScopeParts";
import { useEditEventMutationHandlers } from "./useEditEventMutationHandlers";

afterEach(cleanup);

function makeSeriesSnapshot(
  rows: ReadonlyArray<DocumentRow>,
): DocumentSnapshot {
  return {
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
    rows,
    structuredFields: { calendarName: "Team" },
    syncing: false,
    text: "",
    title: "Team",
    versionVector: "{}",
  };
}

describe("useCalendarDocument recurrence override resilience", () => {
  test("retry after Step 2 failure updates existing override row without duplicating it and merges live exdates", async () => {
    const seriesRow: DocumentRow = {
      createdAt: "2026-07-01T00:00:00.000Z",
      createdBy: "author-1",
      createdByPeer: null,
      fieldEditors: {},
      fields: calendarEventDraftToRowFields({
        allDay: false,
        endDate: "2026-07-01",
        endTime: "10:00",
        exdates: ["2026-07-03"],
        location: "HQ",
        notes: "",
        repeat: "daily",
        repeatInterval: 1,
        repeatUntil: "2026-07-10",
        startDate: "2026-07-01",
        startTime: "09:00",
        timeZone: "UTC",
        title: "Daily Standup",
      }),
      id: "series-1",
      updatedAt: "2026-07-01T00:00:00.000Z",
      updatedBy: "author-1",
      updatedByPeer: null,
    };

    const addedRows: Array<Record<string, string>> = [];
    const updatedCalls: Array<{ id: string; patch: Record<string, string> }> =
      [];
    let failSeriesUpdateOnce = true;

    const store = {
      ...createHistoricalDocumentStore(makeSeriesSnapshot([seriesRow])).store,
      addRow: async (fields: Record<string, string>) => {
        addedRows.push(fields);
        return `override-${addedRows.length}`;
      },
      updateRowFields: async (id: string, patch: Record<string, string>) => {
        if (id === "series-1" && failSeriesUpdateOnce) {
          failSeriesUpdateOnce = false;
          throw new Error("transient write failure");
        }
        updatedCalls.push({ id, patch });
      },
    };

    const outcomes: Array<{ ok: boolean; overrideRowId: string | null }> = [];
    function Probe() {
      const calendar = useCalendarDocument();
      const pendingIdRef = useRef<string | null>(null);
      return (
        <button
          onClick={() => {
            void calendar
              .overrideEventOccurrence({
                existingOverrideRowId: pendingIdRef.current,
                occurrenceDate: "2026-07-02",
                overrideDraft: {
                  allDay: false,
                  endDate: "2026-07-02",
                  endTime: "11:30",
                  exdates: [],
                  location: "Cafe",
                  notes: "",
                  repeat: "",
                  repeatInterval: 1,
                  repeatUntil: "",
                  startDate: "2026-07-02",
                  startTime: "10:30",
                  timeZone: "UTC",
                  title:
                    pendingIdRef.current === null
                      ? "Standup (Moved)"
                      : "Standup (Moved v2)",
                },
                seriesId: "series-1",
              })
              .then((res) => {
                pendingIdRef.current = res.ok ? null : res.overrideRowId;
                outcomes.push(res);
              });
          }}
          type="button"
        >
          Save Override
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

    // Attempt 1: Step 1 creates override-1, Step 2 fails -> returns ok: false with overrideRowId.
    fireEvent.click(view.getByRole("button", { name: "Save Override" }));
    await waitFor(() => expect(outcomes).toHaveLength(1));
    expect(outcomes[0]).toEqual({ ok: false, overrideRowId: "override-1" });
    expect(addedRows).toHaveLength(1);

    // Attempt 2 (Retry): updates override-1 (no duplicate addRow!) and merges exdates cleanly.
    fireEvent.click(view.getByRole("button", { name: "Save Override" }));
    await waitFor(() => expect(outcomes).toHaveLength(2));
    expect(outcomes[1]).toEqual({ ok: true, overrideRowId: "override-1" });
    expect(addedRows).toHaveLength(1);
    expect(updatedCalls).toEqual([
      {
        id: "override-1",
        patch: expect.objectContaining({ title: "Standup (Moved v2)" }),
      },
      {
        id: "series-1",
        patch: { exdates: "2026-07-02,2026-07-03" },
      },
    ]);
  });

  test("CalendarRecurringDeleteDialog dispatches occurrence or series deletion based on selected choice", async () => {
    let deletedOccurrence = 0;
    let deletedSeries = 0;
    const view = render(
      <CalendarRecurringDeleteDialog
        defaultScope="occurrence"
        eventTitle="Daily Standup"
        occurrenceDate="2026-07-02"
        onCancel={() => {}}
        onDeleteOccurrence={async () => {
          deletedOccurrence += 1;
          return true;
        }}
        onDeleteSeries={async () => {
          deletedSeries += 1;
          return true;
        }}
      />,
    );

    // Defaults to deleting only the selected occurrence.
    fireEvent.click(view.getByRole("button", { name: "Delete Occurrence" }));
    await waitFor(() => expect(deletedOccurrence).toBe(1));
    expect(deletedSeries).toBe(0);

    // Switching to "All events in series" calls onDeleteSeries instead.
    fireEvent.click(view.getByLabelText("All events in series"));
    fireEvent.click(view.getByRole("button", { name: "Delete Series" }));
    await waitFor(() => expect(deletedSeries).toBe(1));
  });

  test("unmounting mid-first-save cleans up failed override row, unmounting mid-retry keeps succeeded row, and failed cancel cleanup shows an error", async () => {
    const seriesEvent: CalendarEventRecord = {
      allDay: true,
      endDate: "2026-07-01",
      endTime: "",
      exdates: [],
      id: "series-1",
      location: "",
      notes: "",
      repeat: "daily",
      repeatInterval: 1,
      repeatUntil: "2026-07-10",
      startDate: "2026-07-01",
      startTime: "",
      timeZone: "",
      title: "Daily Standup",
    };
    const overrideDraft: CalendarEventDraft = {
      ...seriesEvent,
      repeat: "",
      repeatUntil: "",
      startDate: "2026-07-02",
      endDate: "2026-07-02",
      title: "Moved Standup",
    };

    // 1) Unmount mid-first-save when exdate write fails -> removes override-1 automatically.
    const removed1: string[] = [];
    let resolveFirstSave!: (v: {
      ok: boolean;
      overrideRowId: string | null;
    }) => void;
    let opSeq = 0;

    function makeMockCalendar(overrides: {
      overrideEventOccurrence: ReturnType<
        typeof useCalendarDocument
      >["overrideEventOccurrence"];
      removeEvent: ReturnType<typeof useCalendarDocument>["removeEvent"];
    }): ReturnType<typeof useCalendarDocument> {
      return {
        addEvent: async () => true,
        addEvents: async () => ({ failedDrafts: [], imported: 0 }),
        canWrite: true,
        currentAuthorId: null,
        events: [seriesEvent],
        excludeEventOccurrence: async () => true,
        fields: {
          calendarName: "Team",
          color: "blue",
          description: "",
          timeZone: "",
        },
        overrideEventOccurrence: overrides.overrideEventOccurrence,
        ready: true,
        removeEvent: overrides.removeEvent,
        resolveRowWriter: () => ({ status: "unknown" }),
        rowById: new Map(),
        setCalendarFields: () => {},
        updateEvent: async () => true,
      };
    }

    function Harness({
      calendar,
      onDiscardResult,
      onGuardedClose,
      onSubmitDone,
    }: {
      readonly calendar: ReturnType<typeof useCalendarDocument>;
      readonly onDiscardResult?: (ok: boolean) => void;
      readonly onGuardedClose?: () => void;
      readonly onSubmitDone?: () => void;
    }) {
      const handlers = useEditEventMutationHandlers({
        calendar,
        dispatchModal: () => {},
        event: seriesEvent,
        isRecurringOverrideMode: true,
        nextModalOpId: () => ++opSeq,
        occurrenceDate: "2026-07-02",
      });
      return (
        <div>
          {handlers.cleanupError ? (
            <p role="alert">{handlers.cleanupError}</p>
          ) : null}
          <button
            onClick={() =>
              void handlers
                .handleSubmit(overrideDraft, seriesEvent)
                .then(() => onSubmitDone?.())
            }
            type="button"
          >
            Submit
          </button>
          <button
            onClick={() =>
              void handlers
                .discardDanglingOverride()
                .then((ok) => onDiscardResult?.(ok))
            }
            type="button"
          >
            Discard
          </button>
          <button
            onClick={() =>
              handlers.requestGuardedAction(() => onGuardedClose?.())
            }
            type="button"
          >
            Cancel
          </button>
        </div>
      );
    }

    const cal1 = makeMockCalendar({
      overrideEventOccurrence: () =>
        new Promise((resolve) => {
          resolveFirstSave = resolve;
        }),
      removeEvent: async (id) => {
        removed1.push(id);
        return true;
      },
    });
    const view1 = render(<Harness calendar={cal1} />);
    fireEvent.click(view1.getByRole("button", { name: "Submit" }));
    view1.unmount();
    expect(removed1).toEqual([]);
    resolveFirstSave({ ok: false, overrideRowId: "override-1" });
    await waitFor(() => expect(removed1).toEqual(["override-1"]));

    // 2) First save fails -> dangling -> retry starts -> unmount mid-retry -> retry succeeds -> row NOT removed!
    const removed2: string[] = [];
    let attempt2 = 0;
    let resolveRetry!: (v: {
      ok: boolean;
      overrideRowId: string | null;
    }) => void;
    const cal2 = makeMockCalendar({
      overrideEventOccurrence: () => {
        attempt2 += 1;
        if (attempt2 === 1) {
          return Promise.resolve({ ok: false, overrideRowId: "override-2" });
        }
        return new Promise((resolve) => {
          resolveRetry = resolve;
        });
      },
      removeEvent: async (id) => {
        removed2.push(id);
        return true;
      },
    });
    const view2 = render(<Harness calendar={cal2} />);
    fireEvent.click(view2.getByRole("button", { name: "Submit" }));
    await waitFor(() => expect(attempt2).toBe(1));
    fireEvent.click(view2.getByRole("button", { name: "Submit" }));
    await waitFor(() => expect(attempt2).toBe(2));
    view2.unmount();
    expect(removed2).toEqual([]);
    resolveRetry({ ok: true, overrideRowId: "override-2" });
    await Promise.resolve();
    expect(removed2).toEqual([]);

    // 3) Failed cleanup on Discard keeps dangling row ID and displays error alert.
    const discardResults: boolean[] = [];
    let submitDone3 = 0;
    let failRemoveOnce = true;
    const cal3 = makeMockCalendar({
      overrideEventOccurrence: async () => ({
        ok: false,
        overrideRowId: "override-3",
      }),
      removeEvent: async () => {
        if (failRemoveOnce) {
          failRemoveOnce = false;
          return false;
        }
        return true;
      },
    });
    const view3 = render(
      <Harness
        calendar={cal3}
        onDiscardResult={(ok) => discardResults.push(ok)}
        onSubmitDone={() => {
          submitDone3 += 1;
        }}
      />,
    );
    fireEvent.click(view3.getByRole("button", { name: "Submit" }));
    await waitFor(() => expect(submitDone3).toBe(1));
    fireEvent.click(view3.getByRole("button", { name: "Discard" }));
    await waitFor(() => expect(discardResults).toEqual([false]));
    expect(view3.getByRole("alert").textContent).toContain(
      "Could not discard the unsaved override copy",
    );
    // Second Discard succeeds now that removeEvent returns true.
    fireEvent.click(view3.getByRole("button", { name: "Discard" }));
    await waitFor(() => expect(discardResults).toEqual([false, true]));
    expect(view3.queryByRole("alert")).toBeNull();
    view3.unmount();

    // 4) Deferred Cancel cleanup resolving after unmount MUST NOT dispatch a stale close!
    let resolveDeferredRemove!: (ok: boolean) => void;
    let submitDone4 = 0;
    let closeCalls = 0;
    const cal4 = makeMockCalendar({
      overrideEventOccurrence: async () => ({
        ok: false,
        overrideRowId: "override-4",
      }),
      removeEvent: () =>
        new Promise((resolve) => {
          resolveDeferredRemove = resolve;
        }),
    });
    const view4 = render(
      <Harness
        calendar={cal4}
        onGuardedClose={() => {
          closeCalls += 1;
        }}
        onSubmitDone={() => {
          submitDone4 += 1;
        }}
      />,
    );
    fireEvent.click(view4.getByRole("button", { name: "Submit" }));
    await waitFor(() => expect(submitDone4).toBe(1));
    fireEvent.click(view4.getByRole("button", { name: "Cancel" }));
    view4.unmount();
    resolveDeferredRemove(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(closeCalls).toBe(0);
  });
});
