import { afterEach, expect, spyOn, test } from "bun:test";
import {
  addDaysIso,
  localTodayIso,
} from "@tearleads/app-domain/document-types/calendar/calendarRecurrence";
import { fireEvent, waitFor, within } from "@testing-library/react";
import {
  createCalendarFromMiniApp,
  createEventFromMiniApp,
  findNamedDialog,
  getCalendarHeading,
  openCalendarWindow,
  resetCalendarPaneEnvironment,
  seedPassportInExplorer,
  waitForNamedDialogWithInput,
} from "../../../test/helpers/calendar/calendarMiniAppHarness";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../../test/helpers/msw/server";
import { renderLifecyclePane } from "../../../test/helpers/pane/paneLifecycleTestUtils";
import {
  createTestHostConfig,
  generateIdentityAndWaitForDb,
  PANE_ASYNC_TEST_TIMEOUT_MS,
} from "../../../test/helpers/pane/paneTestUtils";
import { hasPendingPageDocumentWrites } from "../../providers/db/pageDocumentWrites";

afterEach(resetCalendarPaneEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

test(
  "Calendar mini-app creates a calendar and event, switches views, overlays vault expirations, and opens source documents in Explorer",
  async () => {
    const today = localTodayIso();
    const { view } = renderLifecyclePane(createTestHostConfig());
    await generateIdentityAndWaitForDb(view);

    // Seed a Passport document expiring today via Explorer so Calendar can
    // display it under the Expirations & Renewals overlay. Close Explorer so
    // the later "Open in Explorer" hand-off proves it reopens directly to it.
    await seedPassportInExplorer(view, {
      expirationDate: today,
      fullName: "Taylor Morgan",
    });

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
    await createCalendarFromMiniApp(view, calendarWindow, "Household", {
      color: "Green",
    });

    // Edit calendar metadata from the sidebar Edit button.
    fireEvent.click(cal.getByRole("button", { name: "Edit Household" }));
    const { dialog: editCalDialog, input: editCalName } =
      await waitForNamedDialogWithInput(view, "Edit Calendar", "Calendar Name");
    fireEvent.change(editCalName, { target: { value: "Family" } });
    fireEvent.click(
      within(editCalDialog).getByRole("button", { name: "Save Calendar" }),
    );
    await waitFor(() => expect(cal.getByLabelText("Family")).toBeTruthy());

    // Create an event on the new calendar.
    await createEventFromMiniApp({
      calendarWindow,
      title: "Soccer Game",
      view,
    });
    await waitFor(() =>
      expect(cal.getByRole("button", { name: "Soccer Game" })).toBeTruthy(),
    );

    // Click the event to edit its title directly in the Calendar mini-app.
    fireEvent.click(cal.getByRole("button", { name: "Soccer Game" }));
    const editEventDialog = await findNamedDialog(view, "Edit Event");
    const editTitleInput = await waitFor(() => {
      const input = within(editEventDialog).getByLabelText("Event Title");
      if (!(input instanceof HTMLInputElement)) {
        throw new Error("Expected Event Title input.");
      }
      expect(input.value).toBe("Soccer Game");
      return input;
    });
    fireEvent.change(editTitleInput, { target: { value: "Soccer Finals" } });
    fireEvent.click(
      within(editEventDialog).getByRole("button", { name: "Save Event" }),
    );
    await waitFor(() =>
      expect(cal.getByRole("button", { name: "Soccer Finals" })).toBeTruthy(),
    );
    // Entries fill with their calendar's theme color rather than a side stripe.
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
    const deleteFlowDialog = within(await findNamedDialog(view, "Edit Event"));
    fireEvent.click(
      await deleteFlowDialog.findByRole("button", { name: "Delete" }),
    );
    const confirmDelete = within(await findNamedDialog(view, "Delete event?"));
    fireEvent.click(confirmDelete.getByRole("button", { name: "Delete" }));
    await waitFor(() =>
      expect(
        cal.getByRole("region", { name: "Agenda" }).textContent,
      ).not.toContain("Soccer Finals"),
    );

    // The Passport expiration opens in the Agenda's place, and Back returns
    // to its row.
    const expiration = { name: /expires/iu };
    fireEvent.click(cal.getByRole("button", expiration));
    const detail = within(await cal.findByRole("region", expiration));
    expect(within(view.baseElement).queryByRole("dialog")).toBeNull();
    expect(cal.queryByRole("region", { name: "Agenda" })).toBeNull();
    expect(detail.getByText("Expiration")).toBeTruthy();
    expect(document.activeElement?.textContent).toMatch(/expires/iu);
    fireEvent.click(cal.getByRole("button", { name: "Back" }));
    const row = await cal.findByRole("button", expiration);
    expect(document.activeElement).toBe(row);

    // "Open in Explorer" hands off to the Passport document.
    fireEvent.click(row);
    fireEvent.click(
      await cal.findByRole("button", { name: "Open in Explorer" }),
    );
    await waitFor(
      () => {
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
      createTestHostConfig(),
    );
    await generateIdentityAndWaitForDb(view);

    const calendarWindow = await openCalendarWindow(view);
    const cal = within(calendarWindow);

    // Create a calendar and two events years in the past and future,
    // leaving Today itself with 0 events.
    await createCalendarFromMiniApp(view, calendarWindow, "Archive");

    for (const [title, dateIso] of [
      ["Autumn Milestone", fiveYearsAgo],
      ["Spring Conference", eightYearsAhead],
    ] as const) {
      await createEventFromMiniApp({
        calendarWindow,
        endDate: dateIso,
        startDate: dateIso,
        title,
        view,
        waitForClose: true,
      });
    }
    await waitFor(() => expect(hasPendingPageDocumentWrites()).toBe(false));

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
    const initialHeading = getCalendarHeading(calendarWindow);
    fireEvent.click(cal.getByRole("button", { name: "Next period" }));
    expect(getCalendarHeading(calendarWindow)).not.toBe(initialHeading);
    fireEvent.click(cal.getByRole("button", { name: "Previous period" }));
    expect(getCalendarHeading(calendarWindow)).toBe(initialHeading);
    fireEvent.click(cal.getByRole("button", { name: "Next period" }));
    fireEvent.click(cal.getByRole("button", { name: "Today" }));
    expect(getCalendarHeading(calendarWindow)).toBe(initialHeading);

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
