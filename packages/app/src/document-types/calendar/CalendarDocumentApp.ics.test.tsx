import { afterEach, expect, test } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/react";
import {
  chooseIcsFile,
  renderPaneWithFileSaver,
} from "../../../test/helpers/calendar/calendarFiles";
import {
  openExplorerStructuredDocEditor,
  resetCalendarPaneEnvironment,
} from "../../../test/helpers/calendar/calendarMiniAppHarness";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../../test/helpers/msw/server";
import { PANE_ASYNC_TEST_TIMEOUT_MS } from "../../../test/helpers/pane/paneTestUtils";
import { hasPendingPageDocumentWrites } from "../../providers/db/pageDocumentWrites";

afterEach(resetCalendarPaneEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

const SAMPLE_ICS = [
  "BEGIN:VCALENDAR",
  "VERSION:2.0",
  "X-WR-CALNAME:Team Milestones",
  "BEGIN:VEVENT",
  "UID:evt-launch@example.com",
  "DTSTART;VALUE=DATE:20270415",
  "DTEND;VALUE=DATE:20270417",
  "SUMMARY:Product Launch",
  "LOCATION:HQ Main Hall",
  "END:VEVENT",
  "BEGIN:VEVENT",
  "UID:evt-sync@example.com",
  "DTSTART;TZID=America/New_York:20270420T093000",
  "DTEND;TZID=America/New_York:20270420T103000",
  "RRULE:FREQ=WEEKLY;INTERVAL=2",
  "SUMMARY:Biweekly Review",
  "END:VEVENT",
  "BEGIN:VEVENT",
  "UID:evt-cancelled@example.com",
  "STATUS:CANCELLED",
  "DTSTART;VALUE=DATE:20270425",
  "SUMMARY:Cancelled Sync",
  "END:VEVENT",
  "END:VCALENDAR",
];

test(
  "Calendar document imports .ics events, exports RFC 5545 .ics via FileSaver, and keeps Export available in History",
  async () => {
    const { savedCalendar, view } = await renderPaneWithFileSaver();
    const { explorer, firstInput: nameInput } =
      await openExplorerStructuredDocEditor(view, "Calendar", "Calendar Name");
    const panel = within(explorer);
    fireEvent.change(nameInput, { target: { value: "Roadmap 2027" } });

    // Import an .ics file directly into the calendar document.
    chooseIcsFile(
      panel.getByLabelText("Import .ics file"),
      "milestones.ics",
      SAMPLE_ICS,
    );

    await waitFor(
      () => {
        const list = panel.getByRole("list", { name: "Calendar events" });
        expect(list.textContent).toContain("Product Launch");
        expect(list.textContent).toContain("HQ Main Hall");
        expect(list.textContent).toContain("Biweekly Review");
        expect(list.textContent).toContain("Every 2 weeks");
        expect(list.textContent).not.toContain("Cancelled Sync");
      },
      { timeout: PANE_ASYNC_TEST_TIMEOUT_MS },
    );
    const importNotice = await panel.findByText(
      "Imported 2 events, 1 skipped.",
    );
    expect(importNotice.getAttribute("role")).toBe("status");
    await waitFor(() => expect(hasPendingPageDocumentWrites()).toBe(false));

    // Export the calendar as .ics and verify saved bytes + RFC 5545 structure.
    fireEvent.click(panel.getByRole("button", { name: "Export .ics" }));
    const exportedText = await savedCalendar("roadmap-2027.ics");
    expect(exportedText).toContain("BEGIN:VCALENDAR\r\n");
    expect(exportedText).toContain("X-WR-CALNAME:Roadmap 2027\r\n");
    expect(exportedText).toContain("SUMMARY:Product Launch\r\n");
    expect(exportedText).toContain("DTSTART;VALUE=DATE:20270415\r\n");
    expect(exportedText).toContain("DTEND;VALUE=DATE:20270417\r\n");
    expect(exportedText).toContain("SUMMARY:Biweekly Review\r\n");
    expect(exportedText).toContain("RRULE:FREQ=WEEKLY;INTERVAL=2\r\n");

    // In read-only History mode, Export .ics stays available while Import .ics is hidden.
    fireEvent.click(panel.getByRole("button", { name: "History" }));
    await waitFor(() => {
      expect(panel.queryByRole("button", { name: "Import .ics" })).toBeNull();
      expect(panel.getByRole("button", { name: "Export .ics" })).toBeTruthy();
    });
  },
  PANE_ASYNC_TEST_TIMEOUT_MS,
);
