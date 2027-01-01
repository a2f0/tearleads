import { afterEach, expect, test } from "bun:test";
import { localTodayIso } from "@tearleads/app-domain/document-types/calendar/calendarRecurrence";
import {
  type BoundFunctions,
  fireEvent,
  type queries,
  waitFor,
  within,
} from "@testing-library/react";
import {
  chooseIcsFile,
  renderPaneWithFileSaver,
} from "../../../test/helpers/calendar/calendarFiles";
import {
  findNamedDialog,
  openCalendarWindow,
  resetCalendarPaneEnvironment,
} from "../../../test/helpers/calendar/calendarMiniAppHarness";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../../test/helpers/msw/server";
import { PANE_ASYNC_TEST_TIMEOUT_MS } from "../../../test/helpers/pane/paneTestUtils";
import { hasPendingPageDocumentWrites } from "../../providers/db/pageDocumentWrites";

afterEach(resetCalendarPaneEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

const IMPORT_DIALOG = "Import Calendar (.ics)";

async function submitImport(dialog: BoundFunctions<typeof queries>) {
  const button = await dialog.findByRole<HTMLButtonElement>("button", {
    name: "Import 1 Event",
  });
  await waitFor(() => expect(button.disabled).toBe(false));
  fireEvent.click(button);
}

function compactIso(dateIso: string): string {
  return dateIso.replace(/-/gu, "");
}

test(
  "Calendar mini-app imports .ics into a new calendar, imports into an existing calendar, and exports .ics from Edit Calendar",
  async () => {
    const today = localTodayIso();
    const todayCompact = compactIso(today);
    const { savedCalendar, view } = await renderPaneWithFileSaver();
    const calendarWindow = await openCalendarWindow(view);
    const cal = within(calendarWindow);

    // 1) Import .ics into a brand-new calendar (no calendars exist yet).
    fireEvent.click(await cal.findByRole("button", { name: "Import .ics" }));
    const firstDialog = within(await findNamedDialog(view, IMPORT_DIALOG));
    chooseIcsFile(
      firstDialog.getByLabelText("iCalendar File (.ics)"),
      "holidays.ics",
      [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "X-WR-CALNAME:Imported Holidays",
        "BEGIN:VEVENT",
        "UID:hol-1@example.com",
        `DTSTART;VALUE=DATE:${todayCompact}`,
        "SUMMARY:Founders Day",
        "END:VEVENT",
        "END:VCALENDAR",
      ],
    );
    await waitFor(() => {
      expect(firstDialog.getByRole("status").textContent).toContain(
        "1 event ready to import",
      );
      const nameField =
        firstDialog.getByLabelText<HTMLInputElement>("Calendar Name");
      expect(nameField.value).toBe("Imported Holidays");
    });
    await submitImport(firstDialog);

    await waitFor(
      () => {
        expect(cal.getByLabelText("Imported Holidays")).toBeTruthy();
        expect(cal.getByRole("button", { name: "Founders Day" })).toBeTruthy();
      },
      { timeout: PANE_ASYNC_TEST_TIMEOUT_MS },
    );
    await waitFor(() => expect(hasPendingPageDocumentWrites()).toBe(false));

    // 2) Import a second .ics into the existing "Imported Holidays" calendar.
    fireEvent.click(cal.getByRole("button", { name: "Import .ics" }));
    const secondDialog = within(await findNamedDialog(view, IMPORT_DIALOG));
    chooseIcsFile(
      secondDialog.getByLabelText("iCalendar File (.ics)"),
      "picnic.ics",
      [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "BEGIN:VEVENT",
        "UID:hol-2@example.com",
        `DTSTART;VALUE=DATE:${todayCompact}`,
        "SUMMARY:Community Picnic",
        "END:VEVENT",
        "END:VCALENDAR",
      ],
    );
    await submitImport(secondDialog);

    await waitFor(
      () => {
        expect(
          cal.getByRole("button", { name: "Community Picnic" }),
        ).toBeTruthy();
      },
      { timeout: PANE_ASYNC_TEST_TIMEOUT_MS },
    );
    await waitFor(() => expect(hasPendingPageDocumentWrites()).toBe(false));

    // 3) Export the calendar via Edit Calendar -> Export .ics and confirm both events appear.
    fireEvent.click(
      cal.getByRole("button", { name: "Edit Imported Holidays" }),
    );
    const editDialog = within(await findNamedDialog(view, "Edit Calendar"));
    const exportBtn = await editDialog.findByRole("button", {
      name: "Export .ics",
    });
    fireEvent.click(exportBtn);
    const icsText = await savedCalendar("imported-holidays.ics");
    expect(icsText).toContain("X-WR-CALNAME:Imported Holidays\r\n");
    expect(icsText).toContain("SUMMARY:Founders Day\r\n");
    expect(icsText).toContain("SUMMARY:Community Picnic\r\n");
  },
  PANE_ASYNC_TEST_TIMEOUT_MS,
);
