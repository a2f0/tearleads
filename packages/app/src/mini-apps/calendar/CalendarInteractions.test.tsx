import { afterEach, expect, test } from "bun:test";
import {
  addDaysIso,
  localTodayIso,
} from "@tearleads/app-domain/document-types/calendar/calendarRecurrence";
import { hasPendingLocalDocumentWrites } from "@tearleads/client-sdk";
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../../test/helpers/msw/server";
import { renderLifecyclePane } from "../../../test/helpers/paneLifecycleTestUtils";
import {
  cleanupPaneTestEnvironment,
  clickPaneAppMenuItem,
  createTestHostConfig,
  generateIdentityAndWaitForDb,
  openExplorer,
  openExplorerNewStructuredDocumentRoute,
  PANE_ASYNC_TEST_TIMEOUT_MS,
} from "../../../test/helpers/paneTestUtils";

afterEach(async () => {
  cleanup();
  globalThis.localStorage.clear();
  await cleanupPaneTestEnvironment();
}, MOCK_SERVER_RESET_TIMEOUT_MS);

async function findCalendarWindow(
  view: ReturnType<typeof renderLifecyclePane>["view"],
): Promise<HTMLElement> {
  let calendarWindow: HTMLElement | null = null;
  await waitFor(() => {
    const windows = Array.from(
      view.container.querySelectorAll<HTMLElement>(".window"),
    );
    calendarWindow =
      windows.find((win) =>
        within(win).queryByRole("button", { name: "Today" }),
      ) ?? null;
    expect(calendarWindow).toBeTruthy();
  });
  if (!calendarWindow) {
    throw new Error("Calendar window did not open.");
  }
  return calendarWindow;
}

async function createCalendarFromMiniApp(
  view: ReturnType<typeof renderLifecyclePane>["view"],
  calendarWindow: HTMLElement,
  name: string,
): Promise<void> {
  const cal = within(calendarWindow);
  const [newCalButton] = cal.getAllByRole("button", { name: "New Calendar" });
  if (!newCalButton) throw new Error("Expected New Calendar button.");
  fireEvent.click(newCalButton);
  const dialog = within(
    await within(view.baseElement).findByRole("dialog", {
      name: "New Calendar",
    }),
  );
  const nameInput = await waitFor(() => {
    const input = dialog.getByLabelText("Calendar Name");
    if (!(input instanceof HTMLInputElement)) {
      throw new Error("Expected Calendar Name input.");
    }
    expect(input.disabled).toBe(false);
    return input;
  });
  fireEvent.change(nameInput, { target: { value: name } });
  fireEvent.click(dialog.getByRole("button", { name: "Create Calendar" }));
  await waitFor(() => expect(cal.getByLabelText(name)).toBeTruthy());
}

test(
  "Open in Calendar hand-off opens Calendar, un-hides hidden target calendar, and clears route segments",
  async () => {
    const today = localTodayIso();
    const { view, sdk } = renderLifecyclePane(
      createTestHostConfig({
        localIdentityNamespace: "calendar-open-in-calendar",
      }),
    );
    await generateIdentityAndWaitForDb(view);

    const explorer = await openExplorer(view);
    const explorerPanel = within(explorer);
    await openExplorerNewStructuredDocumentRoute(explorer);
    fireEvent.click(explorerPanel.getByRole("button", { name: "Calendar" }));

    const nameInput = await waitFor(() => {
      const control = explorerPanel.getByRole<HTMLInputElement>("textbox", {
        name: "Calendar Name",
      });
      expect(control.disabled).toBe(false);
      return control;
    });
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
    await waitFor(() =>
      expect(hasPendingLocalDocumentWrites(sdk().domainScope)).toBe(false),
    );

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
    const { view } = renderLifecyclePane(
      createTestHostConfig({
        localIdentityNamespace: "calendar-interactions-shortcuts",
      }),
    );
    await generateIdentityAndWaitForDb(view);

    fireEvent.contextMenu(view.getByRole("application"), {
      clientX: 140,
      clientY: 140,
    });
    clickPaneAppMenuItem(view, "Calendar");
    const calendarWindow = await findCalendarWindow(view);
    const cal = within(calendarWindow);

    await createCalendarFromMiniApp(view, calendarWindow, "Personal");
    await createCalendarFromMiniApp(view, calendarWindow, "Shared");

    const calendarRoot =
      calendarWindow.querySelector<HTMLElement>(".calendar-app");
    if (!calendarRoot) throw new Error("Expected .calendar-app root.");

    // Press "n" to open New Event, type a draft, switch calendar, and confirm
    // the typed title and select focus are preserved before submitting.
    fireEvent.keyDown(calendarRoot, { key: "n" });
    const createDialog = within(
      await within(view.baseElement).findByRole("dialog", {
        name: "New Event",
      }),
    );
    const titleInput = await waitFor(() => {
      const input = createDialog.getByLabelText("Event Title");
      if (!(input instanceof HTMLInputElement)) {
        throw new Error("Expected Event Title input.");
      }
      expect(input.disabled).toBe(false);
      return input;
    });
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
    const initialHeading = calendarRoot.querySelector(
      ".calendar-toolbar-heading",
    )?.textContent;
    fireEvent.click(cal.getByRole("button", { name: "Next period" }));
    expect(
      calendarRoot.querySelector(".calendar-toolbar-heading")?.textContent,
    ).not.toBe(initialHeading);
    fireEvent.keyDown(calendarRoot, { key: "t" });
    expect(
      calendarRoot.querySelector(".calendar-toolbar-heading")?.textContent,
    ).toBe(initialHeading);

    // A two-finger horizontal trackpad swipe steps Month, Week, and Day.
    const heading = () =>
      calendarRoot.querySelector(".calendar-toolbar-heading")?.textContent;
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
    fireEvent.click(
      cal.getByRole("button", { name: `Add event on ${today} at 09:00` }),
    );
    const nineDialog = within(
      await within(view.baseElement).findByRole("dialog", {
        name: "New Event",
      }),
    );
    expect(
      nineDialog.getByLabelText<HTMLInputElement>("Start Time").value,
    ).toBe("09:00");
    expect(nineDialog.getByLabelText<HTMLInputElement>("End Time").value).toBe(
      "10:00",
    );
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() =>
      expect(within(view.baseElement).queryByRole("dialog")).toBeNull(),
    );

    // Clicking the 23:00 slot pre-fills 23:00-23:59 (non-zero duration).
    fireEvent.click(
      cal.getByRole("button", { name: `Add event on ${today} at 23:00` }),
    );
    const lateDialog = within(
      await within(view.baseElement).findByRole("dialog", {
        name: "New Event",
      }),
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
    const { view } = renderLifecyclePane(
      createTestHostConfig({
        localIdentityNamespace: "calendar-date-context-menu",
      }),
    );
    await generateIdentityAndWaitForDb(view);

    fireEvent.contextMenu(view.getByRole("application"), {
      clientX: 140,
      clientY: 140,
    });
    clickPaneAppMenuItem(view, "Calendar");
    const calendarWindow = await findCalendarWindow(view);
    const cal = within(calendarWindow);

    // Before creating a calendar, right-clicking a date disables New Event and
    // offers New Calendar so the user can create one right from the menu.
    const todayCell = calendarWindow.querySelector<HTMLElement>(
      `.calendar-month-cell[data-date="${today}"]`,
    );
    if (!todayCell) throw new Error(`Expected month cell for ${today}.`);
    fireEvent.contextMenu(todayCell, { clientX: 200, clientY: 200 });
    const initialMenu = view.baseElement.querySelector<HTMLElement>(".menu");
    if (!initialMenu) throw new Error("Expected date context menu.");
    expect(
      within(initialMenu).getByRole<HTMLButtonElement>("button", {
        name: "New Event",
      }).disabled,
    ).toBe(true);
    fireEvent.click(
      within(initialMenu).getByRole("button", { name: "New Calendar" }),
    );
    const createCalDialog = within(
      await within(view.baseElement).findByRole("dialog", {
        name: "New Calendar",
      }),
    );
    const calNameInput = await waitFor(() => {
      const input = createCalDialog.getByLabelText("Calendar Name");
      if (!(input instanceof HTMLInputElement)) {
        throw new Error("Expected Calendar Name input.");
      }
      expect(input.disabled).toBe(false);
      return input;
    });
    fireEvent.change(calNameInput, { target: { value: "Work" } });
    fireEvent.click(
      createCalDialog.getByRole("button", { name: "Create Calendar" }),
    );
    await waitFor(() => expect(cal.getByLabelText("Work")).toBeTruthy());

    // Right-clicking another date in Month view opens New Event pre-filled to
    // that date; calendar view shortcuts are ignored while the menu is open.
    const targetCell = calendarWindow.querySelector<HTMLElement>(
      `.calendar-month-cell[data-date="${targetDate}"]`,
    );
    if (!targetCell) throw new Error(`Expected month cell for ${targetDate}.`);
    const calendarRoot =
      calendarWindow.querySelector<HTMLElement>(".calendar-app");
    if (!calendarRoot) throw new Error("Expected .calendar-app root.");

    fireEvent.contextMenu(targetCell, { clientX: 240, clientY: 220 });
    const monthMenu = view.baseElement.querySelector<HTMLElement>(".menu");
    if (!monthMenu) throw new Error("Expected Month date context menu.");
    fireEvent.keyDown(calendarRoot, { key: "2" });
    expect(cal.getByRole("region", { name: "Month grid" })).toBeTruthy();

    fireEvent.click(
      within(monthMenu).getByRole("button", { name: "New Event" }),
    );
    const createDialog = within(
      await within(view.baseElement).findByRole("dialog", {
        name: "New Event",
      }),
    );
    const titleInput = await waitFor(() => {
      const input = createDialog.getByLabelText("Event Title");
      if (!(input instanceof HTMLInputElement)) {
        throw new Error("Expected Event Title input.");
      }
      expect(input.disabled).toBe(false);
      return input;
    });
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
    fireEvent.contextMenu(miniMonthBtn, { clientX: 80, clientY: 160 });
    const modalBlockedMenu =
      view.baseElement.querySelector<HTMLElement>(".menu");
    if (!modalBlockedMenu) {
      throw new Error("Expected sidebar mini-month context menu.");
    }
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
    fireEvent.contextMenu(
      cal.getByRole("button", { name: `Add event on ${today} at 14:00` }),
      { clientX: 260, clientY: 280 },
    );
    const slotMenu = view.baseElement.querySelector<HTMLElement>(".menu");
    if (!slotMenu) throw new Error("Expected slot context menu.");
    fireEvent.click(
      within(slotMenu).getByRole("button", { name: "New Event" }),
    );
    const timedDialog = within(
      await within(view.baseElement).findByRole("dialog", {
        name: "New Event",
      }),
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
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() =>
      expect(within(view.baseElement).queryByRole("dialog")).toBeNull(),
    );

    // Right-clicking a date in the sidebar mini-month targets that date too.
    fireEvent.contextMenu(miniMonthBtn, { clientX: 80, clientY: 160 });
    const miniMenu = view.baseElement.querySelector<HTMLElement>(".menu");
    if (!miniMenu) throw new Error("Expected mini-month context menu.");
    fireEvent.click(
      within(miniMenu).getByRole("button", { name: "New Event" }),
    );
    const miniDialog = within(
      await within(view.baseElement).findByRole("dialog", {
        name: "New Event",
      }),
    );
    expect(
      miniDialog.getByLabelText<HTMLInputElement>("Start Date").value,
    ).toBe(miniMonthDate);
  },
  PANE_ASYNC_TEST_TIMEOUT_MS,
);
