import { afterEach, expect, test } from "bun:test";
import { ICS_MIME_TYPE } from "@tearleads/app-domain/document-types/calendar/calendarIcs";
import { localTodayIso } from "@tearleads/app-domain/document-types/calendar/calendarRecurrence";
import type { SaveFileRequest } from "@tearleads/client-sdk";
import { fireEvent, waitFor, within } from "@testing-library/react";
import {
  openCalendarWindow,
  resetCalendarPaneEnvironment,
} from "../../../test/helpers/calendar/calendarMiniAppHarness";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../../test/helpers/msw/server";
import {
  createTestHostConfig,
  generateIdentityAndWaitForDb,
  PANE_ASYNC_TEST_TIMEOUT_MS,
  renderPane,
} from "../../../test/helpers/pane/paneTestUtils";
import { hasPendingPageDocumentWrites } from "../../providers/db/pageDocumentWrites";

afterEach(resetCalendarPaneEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

function compactIso(dateIso: string): string {
  return dateIso.replace(/-/gu, "");
}

test(
  "Calendar mini-app imports .ics into a new calendar, imports into an existing calendar, and exports .ics from Edit Calendar",
  async () => {
    const today = localTodayIso();
    const todayCompact = compactIso(today);
    const savedFiles: SaveFileRequest[] = [];
    const hostConfig = createTestHostConfig().withOverrides({
      createFileSaver: () => ({
        saveFile: async (request) => {
          savedFiles.push(request);
        },
      }),
    });
    const view = renderPane({ hostConfig });
    await generateIdentityAndWaitForDb(view);
    const calendarWindow = await openCalendarWindow(view);
    const cal = within(calendarWindow);

    // 1) Import .ics into a brand-new calendar (no calendars exist yet).
    fireEvent.click(await cal.findByRole("button", { name: "Import .ics" }));
    const firstDialog = within(
      await within(view.baseElement).findByRole("dialog", {
        name: "Import Calendar (.ics)",
      }),
    );
    const firstIcs = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "X-WR-CALNAME:Imported Holidays",
      "BEGIN:VEVENT",
      "UID:hol-1@example.com",
      `DTSTART;VALUE=DATE:${todayCompact}`,
      "SUMMARY:Founders Day",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");
    fireEvent.change(firstDialog.getByLabelText("iCalendar File (.ics)"), {
      target: {
        files: [
          new File([firstIcs], "holidays.ics", { type: "text/calendar" }),
        ],
      },
    });
    await waitFor(() => {
      expect(firstDialog.getByRole("status").textContent).toContain(
        "1 event ready to import",
      );
      const nameField =
        firstDialog.getByLabelText<HTMLInputElement>("Calendar Name");
      expect(nameField.value).toBe("Imported Holidays");
    });
    const submitNewBtn = await waitFor(() => {
      const btn = firstDialog.getByRole<HTMLButtonElement>("button", {
        name: "Import 1 Event",
      });
      expect(btn.disabled).toBe(false);
      return btn;
    });
    fireEvent.click(submitNewBtn);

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
    const secondDialog = within(
      await within(view.baseElement).findByRole("dialog", {
        name: "Import Calendar (.ics)",
      }),
    );
    const secondIcs = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "BEGIN:VEVENT",
      "UID:hol-2@example.com",
      `DTSTART;VALUE=DATE:${todayCompact}`,
      "SUMMARY:Community Picnic",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");
    fireEvent.change(secondDialog.getByLabelText("iCalendar File (.ics)"), {
      target: {
        files: [new File([secondIcs], "picnic.ics", { type: "text/calendar" })],
      },
    });
    const submitExistingBtn = await waitFor(() => {
      const btn = secondDialog.getByRole<HTMLButtonElement>("button", {
        name: "Import 1 Event",
      });
      expect(btn.disabled).toBe(false);
      return btn;
    });
    fireEvent.click(submitExistingBtn);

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
    const editDialog = within(
      await within(view.baseElement).findByRole("dialog", {
        name: "Edit Calendar",
      }),
    );
    const exportBtn = await editDialog.findByRole("button", {
      name: "Export .ics",
    });
    fireEvent.click(exportBtn);
    await waitFor(() => expect(savedFiles).toHaveLength(1));
    const exported = savedFiles[0];
    if (!exported) throw new Error("Expected exported .ics file");
    expect(exported.fileName).toBe("imported-holidays.ics");
    expect(exported.mimeType).toBe(ICS_MIME_TYPE);
    const icsText = new TextDecoder().decode(exported.data);
    expect(icsText).toContain("X-WR-CALNAME:Imported Holidays\r\n");
    expect(icsText).toContain("SUMMARY:Founders Day\r\n");
    expect(icsText).toContain("SUMMARY:Community Picnic\r\n");
  },
  PANE_ASYNC_TEST_TIMEOUT_MS,
);
