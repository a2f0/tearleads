import { afterEach, expect, test } from "bun:test";
import {
  addDaysIso,
  localTodayIso,
} from "@tearleads/app-domain/document-types/calendar/calendarRecurrence";
import { fireEvent, waitFor, within } from "@testing-library/react";
import {
  createCalendarFromMiniApp,
  findNamedDialog,
  openCalendarWindow,
  resetCalendarPaneEnvironment,
  waitForNamedDialogWithInput,
} from "../../../test/helpers/calendar/calendarMiniAppHarness";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../../test/helpers/msw/server";
import {
  generateIdentityAndWaitForDb,
  PANE_ASYNC_TEST_TIMEOUT_MS,
  renderPane,
} from "../../../test/helpers/paneTestUtils";
import { hasPendingPageDocumentWrites } from "../../providers/db/pageDocumentWrites";

afterEach(resetCalendarPaneEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

test(
  "Calendar mini-app edits a single recurring occurrence, deletes another occurrence, and restores an excluded occurrence from the series",
  async () => {
    const today = localTodayIso();
    const dayTwo = addDaysIso(today, 1);
    const dayThree = addDaysIso(today, 2);
    const dayFour = addDaysIso(today, 3);

    const view = renderPane();
    await generateIdentityAndWaitForDb(view);
    const calendarWindow = await openCalendarWindow(view);
    const cal = within(calendarWindow);

    await createCalendarFromMiniApp(view, calendarWindow, "Work");

    // Switch to Agenda view so consecutive daily occurrences are always visible
    // regardless of month/week boundaries.
    fireEvent.click(cal.getByRole("button", { name: "Agenda" }));

    // 1) Create a daily recurring event starting today for 4 days.
    const [newEventBtn] = cal.getAllByRole("button", { name: "New Event" });
    if (!newEventBtn) throw new Error("Expected New Event button");
    fireEvent.click(newEventBtn);
    const { dialog: createDialogEl, input: createTitleInput } =
      await waitForNamedDialogWithInput(view, "New Event", "Event Title");
    const createDialog = within(createDialogEl);
    fireEvent.change(createTitleInput, {
      target: { value: "Daily Standup" },
    });
    fireEvent.change(createDialog.getByLabelText("Start Date"), {
      target: { value: today },
    });
    fireEvent.change(createDialog.getByLabelText("Repeat"), {
      target: { value: "daily" },
    });
    fireEvent.change(createDialog.getByLabelText("Repeat Until"), {
      target: { value: dayFour },
    });
    fireEvent.click(createDialog.getByRole("button", { name: "Add Event" }));

    await waitFor(
      () => {
        const buttons = cal.getAllByRole("button", { name: /Daily Standup/iu });
        expect(buttons).toHaveLength(4);
      },
      { timeout: PANE_ASYNC_TEST_TIMEOUT_MS },
    );
    await waitFor(() => expect(hasPendingPageDocumentWrites()).toBe(false));

    // 2) Click dayTwo's occurrence and edit ONLY that occurrence.
    const initialButtons = cal.getAllByRole("button", {
      name: /Daily Standup/iu,
    });
    const secondOccurrenceBtn = initialButtons[1];
    if (!secondOccurrenceBtn) throw new Error("Expected second occurrence");
    fireEvent.click(secondOccurrenceBtn);

    const editDialog = within(await findNamedDialog(view, "Edit Event"));
    const occurrenceBtn = await editDialog.findByRole("button", {
      name: `This occurrence (${dayTwo})`,
    });
    expect(occurrenceBtn.getAttribute("aria-pressed")).toBe("true");
    // Repeat fields are hidden when editing a single occurrence.
    expect(editDialog.queryByLabelText("Repeat")).toBeNull();

    const titleInput = editDialog.getByLabelText("Event Title");
    fireEvent.change(titleInput, {
      target: { value: "Standup (Client Demo)" },
    });
    fireEvent.click(
      editDialog.getByRole("button", { name: "Save This Occurrence" }),
    );

    await waitFor(
      () => {
        expect(
          cal.getByRole("button", { name: /Standup \(Client Demo\)/iu }),
        ).toBeTruthy();
        expect(
          cal.getAllByRole("button", { name: /Daily Standup/iu }),
        ).toHaveLength(3);
      },
      { timeout: PANE_ASYNC_TEST_TIMEOUT_MS },
    );
    await waitFor(() => expect(hasPendingPageDocumentWrites()).toBe(false));

    // 3) Click dayThree's occurrence and delete ONLY that occurrence.
    const remainingAfterOverride = cal.getAllByRole("button", {
      name: /Daily Standup/iu,
    });
    const dayThreeBtn = remainingAfterOverride[1];
    if (!dayThreeBtn) throw new Error("Expected dayThree occurrence");
    fireEvent.click(dayThreeBtn);

    const deleteEditDialog = within(await findNamedDialog(view, "Edit Event"));
    fireEvent.click(
      await deleteEditDialog.findByRole("button", { name: "Delete" }),
    );
    const deleteConfirm = within(
      await findNamedDialog(view, "Delete recurring event?"),
    );
    expect(
      deleteConfirm.getByLabelText<HTMLInputElement>(
        `This occurrence (${dayThree})`,
      ).checked,
    ).toBe(true);
    fireEvent.click(
      deleteConfirm.getByRole("button", { name: "Delete Occurrence" }),
    );

    await waitFor(
      () => {
        expect(
          cal.getAllByRole("button", { name: /Daily Standup/iu }),
        ).toHaveLength(2);
        expect(
          cal.getByRole("button", { name: /Standup \(Client Demo\)/iu }),
        ).toBeTruthy();
      },
      { timeout: PANE_ASYNC_TEST_TIMEOUT_MS },
    );
    await waitFor(() => expect(hasPendingPageDocumentWrites()).toBe(false));

    // 4) Open today's occurrence, switch to "All events in series", restore dayThree, and save.
    const remainingAfterDelete = cal.getAllByRole("button", {
      name: /Daily Standup/iu,
    });
    const firstBtn = remainingAfterDelete[0];
    if (!firstBtn) throw new Error("Expected first occurrence");
    fireEvent.click(firstBtn);

    const seriesDialog = within(await findNamedDialog(view, "Edit Event"));
    fireEvent.click(
      await seriesDialog.findByRole("button", { name: "All events in series" }),
    );
    const skippedList = await seriesDialog.findByRole("list", {
      name: "Skipped occurrences",
    });
    expect(skippedList.textContent).toContain(dayTwo);
    expect(skippedList.textContent).toContain(dayThree);

    fireEvent.click(
      within(skippedList).getByRole("button", { name: `Restore ${dayThree}` }),
    );
    fireEvent.click(seriesDialog.getByRole("button", { name: "Save Event" }));

    await waitFor(
      () => {
        expect(
          cal.getAllByRole("button", { name: /Daily Standup/iu }),
        ).toHaveLength(3);
      },
      { timeout: PANE_ASYNC_TEST_TIMEOUT_MS },
    );
    await waitFor(() => expect(hasPendingPageDocumentWrites()).toBe(false));
  },
  PANE_ASYNC_TEST_TIMEOUT_MS,
);
