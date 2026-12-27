import { afterEach, describe, expect, test } from "bun:test";
import { CALENDAR_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/calendar/calendarDocumentDefinition";
import { calendarEventDraftToRowFields } from "@tearleads/app-domain/document-types/calendar/calendarEventFields";
import type { DocumentRow, DocumentSnapshot } from "@tearleads/client-sdk";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { useRef } from "react";
import { useCalendarDocument } from "../../../document-types/calendar/useCalendarDocument";
import { LogProvider } from "../../../providers/logging/LogProvider";
import { createHistoricalDocumentStore } from "../../../stores/document-history/historicalDocumentStore";
import { DocumentContext } from "../../../stores/documents/DocumentsProvider";
import { CalendarRecurringDeleteDialog } from "./CalendarRecurringScopeParts";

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
});
