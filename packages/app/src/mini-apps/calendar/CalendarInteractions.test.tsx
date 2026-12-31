import { afterEach, expect, test } from "bun:test";
import {
  addDaysIso,
  localTodayIso,
} from "@tearleads/app-domain/document-types/calendar/calendarRecurrence";
import { fireEvent, waitFor, within } from "@testing-library/react";
import {
  clickContextMenuNewEvent,
  createCalendarFromMiniApp,
  dismissDialogWithEscape,
  findCalendarWindow,
  getCalendarHeading,
  getCalendarRoot,
  openCalendarWindow,
  openContextMenuOn,
  openExplorerStructuredDocEditor,
  openSlotNewEventDialog,
  resetCalendarPaneEnvironment,
  submitNewCalendarDialog,
  waitForNamedDialogWithInput,
} from "../../../test/helpers/calendar/calendarMiniAppHarness";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../../test/helpers/msw/server";
import {
  generateIdentityAndWaitForDb,
  PANE_ASYNC_TEST_TIMEOUT_MS,
  renderPane,
} from "../../../test/helpers/pane/paneTestUtils";
import { hasPendingPageDocumentWrites } from "../../providers/db/pageDocumentWrites";

afterEach(resetCalendarPaneEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

async function openReadyPane() {
  const view = renderPane();
  await generateIdentityAndWaitForDb(view);
  return view;
}

test(
  "Open in Calendar hand-off opens Calendar, un-hides hidden target calendar, and clears route segments",
  async () => {
    const today = localTodayIso();
    const view = await openReadyPane();

    const { explorer, firstInput: nameInput } =
      await openExplorerStructuredDocEditor(view, "Calendar", "Calendar Name");
    const explorerPanel = within(explorer);
    fireEvent.change(nameInput, { target: { value: "Work" } });
    fireEvent.click(explorerPanel.getByRole("button", { name: "New Event" }));
    const createRegion = within(
      await explorerPanel.findByRole("region", { name: "New event" }),
    );
    fireEvent.change(createRegion.getByLabelText("Event Title"), {
      target: { value: "Release Sync" },
    });
    fireEvent.change(createRegion.getByLabelText("Start Date"), {
      target: { value: today },
    });
    fireEvent.click(createRegion.getByRole("button", { name: "Add Event" }));
    await waitFor(() => expect(hasPendingPageDocumentWrites()).toBe(false));

    // Click "Open in Calendar" from the Calendar document toolbar.
    fireEvent.click(
      explorerPanel.getByRole("button", { name: "Open in Calendar" }),
    );
    const calendarWindow = await findCalendarWindow(view);
    const cal = within(calendarWindow);
    await waitFor(
      () => {
        expect(cal.getByLabelText("Work")).toBeTruthy();
        expect(cal.getByRole("button", { name: "Release Sync" })).toBeTruthy();
      },
      { timeout: PANE_ASYNC_TEST_TIMEOUT_MS },
    );

    // Hide Work in the Calendar sidebar, then trigger "Open in Calendar" again.
    fireEvent.click(cal.getByLabelText("Work"));
    await waitFor(() =>
      expect(cal.queryByRole("button", { name: "Release Sync" })).toBeNull(),
    );

    fireEvent.click(
      explorerPanel.getByRole("button", { name: "Open in Calendar" }),
    );
    await waitFor(() =>
      expect(cal.getByRole("button", { name: "Release Sync" })).toBeTruthy(),
    );

    // Because calendars/<id> was replaced with [], hiding Work again persists.
    fireEvent.click(cal.getByLabelText("Work"));
    await waitFor(() =>
      expect(cal.queryByRole("button", { name: "Release Sync" })).toBeNull(),
    );
  },
  PANE_ASYNC_TEST_TIMEOUT_MS,
);

test(
  "Calendar preserves event draft and focus across calendar switches, supports keyboard shortcuts, and pre-fills timed slots including 23:00",
  async () => {
    const today = localTodayIso();
    const view = await openReadyPane();
    const calendarWindow = await openCalendarWindow(view);
    const cal = within(calendarWindow);

    await createCalendarFromMiniApp(view, calendarWindow, "Personal");
    await createCalendarFromMiniApp(view, calendarWindow, "Shared");

    const calendarRoot = getCalendarRoot(calendarWindow);

    // Press "n" to open New Event, type a draft, switch calendar, and confirm
    // the typed title and select focus are preserved before submitting.
    fireEvent.keyDown(calendarRoot, { key: "n" });
    const { dialog: createDialogEl, input: titleInput } =
      await waitForNamedDialogWithInput(view, "New Event", "Event Title");
    const createDialog = within(createDialogEl);
    fireEvent.change(titleInput, { target: { value: "Dentist" } });

    const calSelect = createDialog.getByLabelText("Calendar");
    if (!(calSelect instanceof HTMLSelectElement)) {
      throw new Error("Expected Calendar select.");
    }
    const sharedOption = Array.from(calSelect.options).find(
      (option) => option.textContent === "Shared",
    );
    if (!sharedOption) throw new Error("Expected Shared option.");
    calSelect.focus();
    fireEvent.change(calSelect, { target: { value: sharedOption.value } });

    expect(titleInput.value).toBe("Dentist");
    expect(document.activeElement).toBe(calSelect);

    await waitFor(() =>
      expect(
        createDialog.getByRole<HTMLButtonElement>("button", {
          name: "Add Event",
        }).disabled,
      ).toBe(false),
    );
    fireEvent.click(createDialog.getByRole("button", { name: "Add Event" }));
    await waitFor(() =>
      expect(cal.getByRole("button", { name: "Dentist" })).toBeTruthy(),
    );

    // Confirm Dentist was written to Shared, not Personal.
    fireEvent.click(cal.getByLabelText("Personal"));
    expect(cal.getByRole("button", { name: "Dentist" })).toBeTruthy();
    fireEvent.click(cal.getByLabelText("Shared"));
    await waitFor(() =>
      expect(cal.queryByRole("button", { name: "Dentist" })).toBeNull(),
    );
    fireEvent.click(cal.getByLabelText("Shared"));
    await waitFor(() =>
      expect(cal.getByRole("button", { name: "Dentist" })).toBeTruthy(),
    );

    // Keyboard shortcuts switch views (2=week, 3=day, 4=agenda, 1=month) and t=today.
    const heading = () => getCalendarHeading(calendarRoot);
    const initialHeading = heading();
    fireEvent.click(cal.getByRole("button", { name: "Next period" }));
    expect(heading()).not.toBe(initialHeading);
    fireEvent.keyDown(calendarRoot, { key: "t" });
    expect(heading()).toBe(initialHeading);

    // A two-finger horizontal trackpad swipe steps Month, Week, and Day.
    let swipeAt = 0;
    const swipe = (region: string, deltaX: number) => {
      swipeAt += 1000;
      const event = new WheelEvent("wheel", {
        bubbles: true,
        cancelable: true,
        deltaX,
      });
      Object.defineProperty(event, "timeStamp", { value: swipeAt });
      fireEvent(cal.getByRole("region", { name: region }), event);
    };
    for (const [key, region] of [
      ["1", "Month grid"],
      ["2", "Week grid"],
      ["3", "Day grid"],
    ] as const) {
      fireEvent.keyDown(calendarRoot, { key });
      fireEvent.click(cal.getByRole("button", { name: "Next period" }));
      const next = heading();
      fireEvent.click(cal.getByRole("button", { name: "Previous period" }));
      const before = heading();
      expect(next).not.toBe(before);
      swipe(region, 120);
      expect(heading()).toBe(next);
      swipe(region, -120);
      expect(heading()).toBe(before);
    }
    // Month steps land on the 1st, so return to today for the slot checks.
    fireEvent.keyDown(calendarRoot, { key: "t" });

    fireEvent.keyDown(calendarRoot, { key: "2" });
    expect(cal.getByRole("region", { name: "Week grid" })).toBeTruthy();
    fireEvent.keyDown(calendarRoot, { key: "4" });
    expect(cal.getByRole("region", { name: "Agenda" })).toBeTruthy();
    fireEvent.keyDown(calendarRoot, { key: "1" });
    expect(cal.getByRole("region", { name: "Month grid" })).toBeTruthy();
    fireEvent.keyDown(calendarRoot, { key: "3" });
    expect(cal.getByRole("region", { name: "Day grid" })).toBeTruthy();

    // Clicking the 09:00 slot pre-fills 09:00-10:00.
    const nineDialog = within(
      await openSlotNewEventDialog(view, calendarWindow, today, "09:00"),
    );
    expect(
      nineDialog.getByLabelText<HTMLInputElement>("Start Time").value,
    ).toBe("09:00");
    expect(nineDialog.getByLabelText<HTMLInputElement>("End Time").value).toBe(
      "10:00",
    );
    await dismissDialogWithEscape(view);

    // Clicking the 23:00 slot pre-fills 23:00-23:59 (non-zero duration).
    const lateDialog = within(
      await openSlotNewEventDialog(view, calendarWindow, today, "23:00"),
    );
    expect(
      lateDialog.getByLabelText<HTMLInputElement>("Start Time").value,
    ).toBe("23:00");
    expect(lateDialog.getByLabelText<HTMLInputElement>("End Time").value).toBe(
      "23:59",
    );
  },
  PANE_ASYNC_TEST_TIMEOUT_MS,
);

test(
  "Calendar date context menu creates calendars when empty and creates events for right-clicked dates and time slots",
  async () => {
    const today = localTodayIso();
    const targetDate = addDaysIso(today, 1);
    const miniMonthDate = addDaysIso(today, 2);
    const view = await openReadyPane();
    const calendarWindow = await openCalendarWindow(view);
    const cal = within(calendarWindow);

    // Before creating a calendar, right-clicking a date disables New Event and
    // offers New Calendar so the user can create one right from the menu.
    const todayCell = calendarWindow.querySelector<HTMLElement>(
      `.calendar-month-cell[data-date="${today}"]`,
    );
    if (!todayCell) throw new Error(`Expected month cell for ${today}.`);
    const initialMenu = openContextMenuOn(view, todayCell, {
      clientX: 200,
      clientY: 200,
    });
    expect(
      within(initialMenu).getByRole<HTMLButtonElement>("button", {
        name: "New Event",
      }).disabled,
    ).toBe(true);
    fireEvent.click(
      within(initialMenu).getByRole("button", { name: "New Calendar" }),
    );
    await submitNewCalendarDialog(view, calendarWindow, "Work");

    // Right-clicking another date in Month view opens New Event pre-filled to
    // that date; calendar view shortcuts are ignored while the menu is open.
    const targetCell = calendarWindow.querySelector<HTMLElement>(
      `.calendar-month-cell[data-date="${targetDate}"]`,
    );
    if (!targetCell) throw new Error(`Expected month cell for ${targetDate}.`);
    const calendarRoot = getCalendarRoot(calendarWindow);

    const monthMenu = openContextMenuOn(view, targetCell, {
      clientX: 240,
      clientY: 220,
    });
    fireEvent.keyDown(calendarRoot, { key: "2" });
    expect(cal.getByRole("region", { name: "Month grid" })).toBeTruthy();

    fireEvent.click(
      within(monthMenu).getByRole("button", { name: "New Event" }),
    );
    const { dialog: createDialogEl, input: titleInput } =
      await waitForNamedDialogWithInput(view, "New Event", "Event Title");
    const createDialog = within(createDialogEl);
    expect(
      createDialog.getByLabelText<HTMLInputElement>("Start Date").value,
    ).toBe(targetDate);
    expect(
      createDialog.getByLabelText<HTMLInputElement>("End Date").value,
    ).toBe(targetDate);
    expect(
      createDialog.getByLabelText<HTMLInputElement>("All-day event").checked,
    ).toBe(true);

    fireEvent.change(titleInput, { target: { value: "Planning Session" } });

    // While the modal is open, right-clicking a sidebar mini-month date keeps
    // New Event disabled so unsaved form input cannot be replaced.
    const miniMonthBtn = cal.getByRole("button", { name: miniMonthDate });
    const modalBlockedMenu = openContextMenuOn(view, miniMonthBtn, {
      clientX: 80,
      clientY: 160,
    });
    expect(
      within(modalBlockedMenu).getByRole<HTMLButtonElement>("button", {
        name: "New Event",
      }).disabled,
    ).toBe(true);
    fireEvent.mouseDown(createDialog.getByLabelText("Event Title"));
    expect(titleInput.value).toBe("Planning Session");

    fireEvent.click(createDialog.getByRole("button", { name: "Add Event" }));
    await waitFor(() =>
      expect(
        cal.getByRole("button", { name: "Planning Session" }),
      ).toBeTruthy(),
    );

    // Right-clicking a Week time slot pre-fills both the date and start/end time.
    fireEvent.click(cal.getByRole("button", { name: "Week" }));
    const timedDialog = within(
      await clickContextMenuNewEvent(
        view,
        cal.getByRole("button", { name: `Add event on ${today} at 14:00` }),
        { clientX: 260, clientY: 280 },
      ),
    );
    expect(
      timedDialog.getByLabelText<HTMLInputElement>("Start Date").value,
    ).toBe(today);
    expect(
      timedDialog.getByLabelText<HTMLInputElement>("All-day event").checked,
    ).toBe(false);
    expect(
      timedDialog.getByLabelText<HTMLInputElement>("Start Time").value,
    ).toBe("14:00");
    expect(timedDialog.getByLabelText<HTMLInputElement>("End Time").value).toBe(
      "15:00",
    );
    await dismissDialogWithEscape(view);

    // Right-clicking a date in the sidebar mini-month targets that date too.
    const miniDialog = within(
      await clickContextMenuNewEvent(view, miniMonthBtn, {
        clientX: 80,
        clientY: 160,
      }),
    );
    expect(
      miniDialog.getByLabelText<HTMLInputElement>("Start Date").value,
    ).toBe(miniMonthDate);
  },
  PANE_ASYNC_TEST_TIMEOUT_MS,
);
