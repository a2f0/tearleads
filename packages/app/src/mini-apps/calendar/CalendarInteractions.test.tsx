import { afterEach, expect, test } from "bun:test";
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
import { localTodayIso } from "../../document-types/calendar/calendarRecurrence";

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
