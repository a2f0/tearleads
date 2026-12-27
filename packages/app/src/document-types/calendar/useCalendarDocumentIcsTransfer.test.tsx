import { afterEach, describe, expect, test } from "bun:test";
import { CALENDAR_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/calendar/calendarDocumentDefinition";
import type { DocumentSnapshot } from "@tearleads/client-sdk";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { LogProvider } from "../../providers/logging/LogProvider";
import { createHistoricalDocumentStore } from "../../stores/document-history/historicalDocumentStore";
import { DocumentContext } from "../../stores/documents/DocumentsProvider";
import { useCalendarDocument } from "./useCalendarDocument";
import { useCalendarDocumentIcsTransfer } from "./useCalendarDocumentIcsTransfer";

afterEach(cleanup);

const TWO_EVENT_ICS = `BEGIN:VCALENDAR
VERSION:2.0
BEGIN:VEVENT
DTSTART;VALUE=DATE:20260701
SUMMARY:First Milestone
END:VEVENT
BEGIN:VEVENT
DTSTART;VALUE=DATE:20260702
SUMMARY:Second Milestone
END:VEVENT
END:VCALENDAR`.replace(/\n/gu, "\r\n");

describe("useCalendarDocumentIcsTransfer partial failure retry", () => {
  test("retains failed drafts and retries only failed events without duplicating saved rows", async () => {
    const savedTitles: string[] = [];
    let failSecondOnce = true;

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
      structuredFields: { calendarName: "Roadmap", timeZone: "UTC" },
      syncing: false,
      text: "",
      title: "Roadmap",
      versionVector: "{}",
    };
    const store = {
      ...createHistoricalDocumentStore(snapshot).store,
      addRow: async (fields: Record<string, string>) => {
        const title = new Map(Object.entries(fields)).get("title") ?? "";
        if (title === "Second Milestone" && failSecondOnce) {
          failSecondOnce = false;
          return null;
        }
        savedTitles.push(title);
        return `row-${savedTitles.length}`;
      },
    };

    function Harness() {
      const calendar = useCalendarDocument();
      const transfer = useCalendarDocumentIcsTransfer(calendar);
      return (
        <div>
          <output data-testid="notice">
            {transfer.transfer.status === "notice"
              ? transfer.transfer.message
              : transfer.transfer.status}
          </output>
          <button
            onClick={() =>
              void transfer.importIcsFile(
                new File([TWO_EVENT_ICS], "roadmap.ics", {
                  type: "text/calendar",
                }),
              )
            }
            type="button"
          >
            Import
          </button>
          {transfer.pendingRetryCount > 0 ? (
            <button
              onClick={() => void transfer.retryFailedImport()}
              type="button"
            >
              {`Retry ${transfer.pendingRetryCount} Failed`}
            </button>
          ) : null}
        </div>
      );
    }

    const view = render(
      <LogProvider>
        <DocumentContext.Provider value={store}>
          <Harness />
        </DocumentContext.Provider>
      </LogProvider>,
    );

    fireEvent.click(view.getByRole("button", { name: "Import" }));
    const retryBtn = await view.findByRole("button", {
      name: "Retry 1 Failed",
    });
    expect(view.getByTestId("notice").textContent).toContain(
      "Imported 1 event, 1 failed.",
    );
    expect(savedTitles).toEqual(["First Milestone"]);

    fireEvent.click(retryBtn);
    await waitFor(() => {
      expect(view.queryByRole("button", { name: "Retry 1 Failed" })).toBeNull();
      expect(view.getByTestId("notice").textContent).toContain(
        "Imported 2 events.",
      );
    });
    expect(savedTitles).toEqual(["First Milestone", "Second Milestone"]);
  });
});
