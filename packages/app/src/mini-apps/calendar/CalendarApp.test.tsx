import { afterEach, expect, spyOn, test } from "bun:test";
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

async function openCalendarWindow(
  view: ReturnType<typeof renderLifecyclePane>["view"],
): Promise<HTMLElement> {
  fireEvent.contextMenu(view.getByRole("application"), {
    clientX: 140,
    clientY: 140,
  });
  clickPaneAppMenuItem(view, "Calendar");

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

test(
  "Calendar mini-app creates a calendar and event, switches views, overlays vault expirations, and opens source documents in Explorer",
  async () => {
    const today = localTodayIso();
    const { view, sdk } = renderLifecyclePane(
      createTestHostConfig({ localIdentityNamespace: "calendar-mini-app-e2e" }),
    );
    await generateIdentityAndWaitForDb(view);

    // Seed a Passport document expiring today via Explorer so Calendar can
    // display it under the Expirations & Renewals overlay.
    const explorer = await openExplorer(view);
    const explorerPanel = within(explorer);
    await openExplorerNewStructuredDocumentRoute(explorer);
    fireEvent.click(explorerPanel.getByRole("button", { name: "Passport" }));
    const holderInput = await waitFor(() => {
      const control = explorerPanel.getByRole<HTMLInputElement>("textbox", {
        name: "Passport full name",
      });
      expect(control.disabled).toBe(false);
      return control;
    });
    fireEvent.change(holderInput, { target: { value: "Taylor Morgan" } });
    fireEvent.change(explorerPanel.getByLabelText("Passport expiration date"), {
      target: { value: today },
    });
    await waitFor(() =>
      expect(hasPendingLocalDocumentWrites(sdk().domainScope)).toBe(false),
    );
    // Close Explorer so the later "Open in Explorer" hand-off proves it
    // opens Explorer directly to the Passport document.
    fireEvent.click(
      explorerPanel.getByRole("button", { name: "Close window" }),
    );
    await waitFor(() =>
      expect(
        view.queryByRole("textbox", { name: "Passport full name" }),
      ).toBeNull(),
    );

    // Open the Calendar mini-app.
    const calendarWindow = await openCalendarWindow(view);
    const cal = within(calendarWindow);

    // Vault passport expiration renders in Month view via the local index.
    await waitFor(
      () => {
        expect(cal.getByRole("button", { name: /expires/iu })).toBeTruthy();
      },
      { timeout: PANE_ASYNC_TEST_TIMEOUT_MS },
    );

    // Toggle Expirations & Renewals off, then back on.
    const expCheckbox = cal.getByLabelText("Expirations & Renewals");
    fireEvent.click(expCheckbox);
    await waitFor(() =>
      expect(cal.queryByRole("button", { name: /expires/iu })).toBeNull(),
    );
    fireEvent.click(expCheckbox);
    await waitFor(() =>
      expect(cal.getByRole("button", { name: /expires/iu })).toBeTruthy(),
    );

    // Create a new Calendar document in personal root from the Calendar mini-app.
    const [newCalButton] = cal.getAllByRole("button", { name: "New Calendar" });
    if (!newCalButton) throw new Error("Expected New Calendar button.");
    fireEvent.click(newCalButton);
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
    fireEvent.change(calNameInput, { target: { value: "Household" } });
    fireEvent.click(createCalDialog.getByRole("radio", { name: "Green" }));
    fireEvent.click(
      createCalDialog.getByRole("button", { name: "Create Calendar" }),
    );
    await waitFor(() => expect(cal.getByLabelText("Household")).toBeTruthy());

    // Edit calendar metadata from the sidebar Edit button.
    fireEvent.click(cal.getByRole("button", { name: "Edit Household" }));
    const editCalDialog = within(
      await within(view.baseElement).findByRole("dialog", {
        name: "Edit Calendar",
      }),
    );
    const editCalName = await waitFor(() => {
      const input = editCalDialog.getByLabelText("Calendar Name");
      if (!(input instanceof HTMLInputElement)) {
        throw new Error("Expected Edit Calendar Name input.");
      }
      expect(input.disabled).toBe(false);
      return input;
    });
    fireEvent.change(editCalName, { target: { value: "Family" } });
    fireEvent.click(
      editCalDialog.getByRole("button", { name: "Save Calendar" }),
    );
    await waitFor(() => expect(cal.getByLabelText("Family")).toBeTruthy());

    // Create an event on the new calendar.
    const [newEventButton] = cal.getAllByRole("button", { name: "New Event" });
    if (!newEventButton) throw new Error("Expected New Event button.");
    fireEvent.click(newEventButton);
    const createEventDialog = within(
      await within(view.baseElement).findByRole("dialog", {
        name: "New Event",
      }),
    );
    const eventTitleInput = await waitFor(() => {
      const input = createEventDialog.getByLabelText("Event Title");
      if (!(input instanceof HTMLInputElement)) {
        throw new Error("Expected Event Title input.");
      }
      expect(input.disabled).toBe(false);
      return input;
    });
    fireEvent.change(eventTitleInput, { target: { value: "Soccer Game" } });
    fireEvent.click(
      createEventDialog.getByRole("button", { name: "Add Event" }),
    );
    await waitFor(() =>
      expect(cal.getByRole("button", { name: "Soccer Game" })).toBeTruthy(),
    );

    // Click the event to edit its title directly in the Calendar mini-app.
    fireEvent.click(cal.getByRole("button", { name: "Soccer Game" }));
    const editEventDialog = within(
      await within(view.baseElement).findByRole("dialog", {
        name: "Edit Event",
      }),
    );
    const editTitleInput = await waitFor(() => {
      const input = editEventDialog.getByLabelText("Event Title");
      if (!(input instanceof HTMLInputElement)) {
        throw new Error("Expected Event Title input.");
      }
      expect(input.value).toBe("Soccer Game");
      return input;
    });
    fireEvent.change(editTitleInput, { target: { value: "Soccer Finals" } });
    fireEvent.click(
      editEventDialog.getByRole("button", { name: "Save Event" }),
    );
    await waitFor(() =>
      expect(cal.getByRole("button", { name: "Soccer Finals" })).toBeTruthy(),
    );
    // Entries fill with their calendar's theme color rather than a side
    // stripe.
    expect(
      cal.getByRole("button", { name: "Soccer Finals" }).style.backgroundColor,
    ).toBe("var(--calendar-color-green)");

    // Switch through Week, Day, and Agenda views cleanly.
    fireEvent.click(cal.getByRole("button", { name: "Week" }));
    expect(cal.getByRole("region", { name: "Week grid" })).toBeTruthy();
    fireEvent.click(cal.getByRole("button", { name: "Day" }));
    expect(cal.getByRole("region", { name: "Day grid" })).toBeTruthy();
    fireEvent.click(cal.getByRole("button", { name: "Agenda" }));
    const agenda = cal.getByRole("region", { name: "Agenda" });
    expect(agenda.textContent).toContain("Soccer Finals");
    expect(
      within(agenda).getByRole("button", { name: /Soccer Finals/iu }).style
        .backgroundColor,
    ).toBe("var(--calendar-color-green)");

    // Hide Family calendar in the sidebar and confirm the event hides.
    fireEvent.click(cal.getByLabelText("Family"));
    await waitFor(() =>
      expect(
        cal.getByRole("region", { name: "Agenda" }).textContent,
      ).not.toContain("Soccer Finals"),
    );

    // Show Family again, open the event, and delete it through confirmation.
    fireEvent.click(cal.getByLabelText("Family"));
    fireEvent.click(
      await cal.findByRole("button", { name: /Soccer Finals/iu }),
    );
    const deleteFlowDialog = within(
      await within(view.baseElement).findByRole("dialog", {
        name: "Edit Event",
      }),
    );
    fireEvent.click(
      await deleteFlowDialog.findByRole("button", { name: "Delete" }),
    );
    const confirmDelete = within(
      await within(view.baseElement).findByRole("dialog", {
        name: "Delete event?",
      }),
    );
    fireEvent.click(confirmDelete.getByRole("button", { name: "Delete" }));
    await waitFor(() =>
      expect(
        cal.getByRole("region", { name: "Agenda" }).textContent,
      ).not.toContain("Soccer Finals"),
    );

    // Click the Passport expiration in Agenda to open the detail modal and
    // verify "Open in Explorer" hands off to the Passport document.
    fireEvent.click(cal.getByRole("button", { name: /expires/iu }));
    const detailDialog = within(
      await within(view.baseElement).findByRole("dialog"),
    );
    expect(detailDialog.getByText("Expiration")).toBeTruthy();
    fireEvent.click(
      detailDialog.getByRole("button", { name: "Open in Explorer" }),
    );
    await waitFor(
      () => {
        expect(within(view.baseElement).queryByRole("dialog")).toBeNull();
        const windows = Array.from(
          view.container.querySelectorAll<HTMLElement>(".window"),
        );
        const reopenedExplorer = windows.find((win) => win !== calendarWindow);
        expect(reopenedExplorer).toBeTruthy();
        if (!reopenedExplorer) {
          throw new Error("Expected Explorer window to reopen.");
        }
        expect(
          within(reopenedExplorer).getByText("Taylor Morgan"),
        ).toBeTruthy();
      },
      { timeout: PANE_ASYNC_TEST_TIMEOUT_MS },
    );
  },
  PANE_ASYNC_TEST_TIMEOUT_MS,
);

test(
  "Calendar Agenda view renders all past and future events across years with empty Today anchored at the top",
  async () => {
    const today = localTodayIso();
    const fiveYearsAgo = addDaysIso(today, -365 * 5);
    const eightYearsAhead = addDaysIso(today, 365 * 8);

    const { engineClient, view, sdk } = renderLifecyclePane(
      createTestHostConfig({
        localIdentityNamespace: "calendar-agenda-infinite-scroll",
      }),
    );
    await generateIdentityAndWaitForDb(view);

    const calendarWindow = await openCalendarWindow(view);
    const cal = within(calendarWindow);

    // Create a calendar and two events years in the past and future,
    // leaving Today itself with 0 events.
    const [newCalButton] = cal.getAllByRole("button", { name: "New Calendar" });
    if (!newCalButton) throw new Error("Expected New Calendar button.");
    fireEvent.click(newCalButton);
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
    fireEvent.change(calNameInput, { target: { value: "Archive" } });
    fireEvent.click(
      createCalDialog.getByRole("button", { name: "Create Calendar" }),
    );
    await waitFor(() => expect(cal.getByLabelText("Archive")).toBeTruthy());

    for (const [title, dateIso] of [
      ["Autumn Milestone", fiveYearsAgo],
      ["Spring Conference", eightYearsAhead],
    ] as const) {
      const [newEventBtn] = cal.getAllByRole("button", { name: "New Event" });
      if (!newEventBtn) throw new Error("Expected New Event button.");
      fireEvent.click(newEventBtn);
      const dialog = within(
        await within(view.baseElement).findByRole("dialog", {
          name: "New Event",
        }),
      );
      const titleInput = await waitFor(() => {
        const input = dialog.getByLabelText("Event Title");
        if (!(input instanceof HTMLInputElement)) {
          throw new Error("Expected Event Title input.");
        }
        expect(input.disabled).toBe(false);
        return input;
      });
      fireEvent.change(titleInput, { target: { value: title } });
      fireEvent.change(dialog.getByLabelText("Start Date"), {
        target: { value: dateIso },
      });
      fireEvent.change(dialog.getByLabelText("End Date"), {
        target: { value: dateIso },
      });
      fireEvent.click(dialog.getByRole("button", { name: "Add Event" }));
      await waitFor(() =>
        expect(within(view.baseElement).queryByRole("dialog")).toBeNull(),
      );
    }
    await waitFor(() =>
      expect(hasPendingLocalDocumentWrites(sdk().domainScope)).toBe(false),
    );

    // Switch to Agenda view: Today renders with "No events" AND all past/future
    // events across years are immediately present in chronological order!
    fireEvent.click(cal.getByRole("button", { name: "Agenda" }));
    const agenda = cal.getByRole("region", { name: "Agenda" });
    await waitFor(() => {
      const dayDates = Array.from(
        agenda.querySelectorAll("[data-agenda-day]"),
      ).map((el) => el.getAttribute("data-agenda-day"));
      expect(dayDates).toEqual([fiveYearsAgo, today, eightYearsAhead]);
    });
    const todaySection = agenda.querySelector(`[data-agenda-day="${today}"]`);
    expect(todaySection?.textContent).toContain("No events");
    expect(agenda.textContent).toContain("Autumn Milestone");
    expect(agenda.textContent).toContain("Spring Conference");

    // Toolbar Next / Previous period buttons step Agenda by month and Today returns.
    const initialHeading = calendarWindow.querySelector(
      ".calendar-toolbar-heading",
    )?.textContent;
    fireEvent.click(cal.getByRole("button", { name: "Next period" }));
    expect(
      calendarWindow.querySelector(".calendar-toolbar-heading")?.textContent,
    ).not.toBe(initialHeading);
    fireEvent.click(cal.getByRole("button", { name: "Previous period" }));
    expect(
      calendarWindow.querySelector(".calendar-toolbar-heading")?.textContent,
    ).toBe(initialHeading);
    fireEvent.click(cal.getByRole("button", { name: "Next period" }));
    fireEvent.click(cal.getByRole("button", { name: "Today" }));
    expect(
      calendarWindow.querySelector(".calendar-toolbar-heading")?.textContent,
    ).toBe(initialHeading);

    // If a query fails in Agenda view, clicking Today retries the constant-range query and recovers.
    let retryCompleted = false;
    let calendarQueryCalls = 0;
    const activeEngine = engineClient();
    const querySpy = activeEngine
      ? (() => {
          const realDispatch = activeEngine.dispatch.bind(activeEngine);
          return spyOn(activeEngine, "dispatch").mockImplementation(
            async (command) => {
              if (command.method === "queryCalendarDetailed") {
                calendarQueryCalls += 1;
                if (calendarQueryCalls === 1) {
                  throw new Error("Agenda read failed");
                }
                const result = await realDispatch(command);
                retryCompleted = true;
                return result;
              }
              return realDispatch(command);
            },
          );
        })()
      : (() => {
          const realQuery = sdk().containerContents.queryCalendarItems.bind(
            sdk().containerContents,
          );
          return spyOn(
            sdk().containerContents,
            "queryCalendarItems",
          ).mockImplementation(async (input) => {
            calendarQueryCalls += 1;
            if (calendarQueryCalls === 1) {
              throw new Error("Agenda read failed");
            }
            const result = await realQuery(input);
            retryCompleted = true;
            return result;
          });
        })();
    try {
      fireEvent.click(cal.getByLabelText("Birthdays"));
      await waitFor(() =>
        expect(cal.getByText("Agenda read failed")).toBeTruthy(),
      );
      expect(calendarQueryCalls).toBe(1);
      fireEvent.click(cal.getByRole("button", { name: "Today" }));
      await waitFor(() => {
        expect(calendarQueryCalls).toBe(2);
        expect(retryCompleted).toBe(true);
        expect(cal.queryByText("Agenda read failed")).toBeNull();
        expect(agenda.textContent).toContain("Autumn Milestone");
        expect(agenda.textContent).toContain("Spring Conference");
      });
    } finally {
      querySpy.mockRestore();
    }
  },
  PANE_ASYNC_TEST_TIMEOUT_MS,
);
