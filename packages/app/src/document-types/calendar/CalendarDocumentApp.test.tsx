import { afterEach, expect, test } from "bun:test";
import { hasPendingLocalDocumentWrites } from "@tearleads/client-sdk";
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../../test/helpers/msw/server";
import { renderLifecyclePane } from "../../../test/helpers/paneLifecycleTestUtils";
import {
  cleanupPaneTestEnvironment,
  createTestHostConfig,
  generateIdentityAndWaitForDb,
  getPaneStatusText,
  openExplorer,
  openExplorerNewStructuredDocumentRoute,
  PANE_ASYNC_TEST_TIMEOUT_MS,
  renderPane,
  waitForPersistedPaneLocalIdentity,
} from "../../../test/helpers/paneTestUtils";
import { createPersistedPaneStorage } from "../../../test/helpers/persistedPaneStorage";

afterEach(async () => {
  cleanup();
  await cleanupPaneTestEnvironment();
}, MOCK_SERVER_RESET_TIMEOUT_MS);

test(
  "Explorer creates a calendar, edits metadata and events, deletes an event, and persists across restart",
  async () => {
    const storage = createPersistedPaneStorage();
    const localIdentityNamespace = "calendar-document-reopen";
    const hostConfig = createTestHostConfig({
      localIdentityNamespace,
    }).withOverrides({ createSQLiteRuntime: storage.createRuntime });
    const { view, sdk } = renderLifecyclePane(hostConfig);
    await generateIdentityAndWaitForDb(view);
    const explorer = await openExplorer(view);
    const panel = within(explorer);
    await openExplorerNewStructuredDocumentRoute(explorer);
    fireEvent.click(panel.getByRole("button", { name: "Calendar" }));

    const nameInput = await waitFor(() => {
      const control = panel.getByRole<HTMLInputElement>("textbox", {
        name: "Calendar Name",
      });
      expect(control.disabled).toBe(false);
      return control;
    });
    fireEvent.change(nameInput, { target: { value: "Household" } });
    fireEvent.click(panel.getByRole("radio", { name: "Green" }));
    await waitFor(() => expect(nameInput.value).toBe("Household"));

    // Validation alert fires when submitting without a title.
    fireEvent.click(panel.getByRole("button", { name: "New Event" }));
    const createRegion = within(
      await panel.findByRole("region", { name: "New event" }),
    );
    fireEvent.click(createRegion.getByRole("button", { name: "Add Event" }));
    expect(createRegion.getByRole("alert").textContent).toBe(
      "Enter an event title.",
    );

    // Add a recurring timed event.
    fireEvent.change(createRegion.getByLabelText("Event Title"), {
      target: { value: "Family Dinner" },
    });
    fireEvent.change(createRegion.getByLabelText("Start Date"), {
      target: { value: "2027-03-14" },
    });
    fireEvent.click(createRegion.getByLabelText("All-day event"));
    fireEvent.change(createRegion.getByLabelText("Start Time"), {
      target: { value: "18:00" },
    });
    fireEvent.change(createRegion.getByLabelText("End Time"), {
      target: { value: "20:00" },
    });
    fireEvent.change(createRegion.getByLabelText("Repeat"), {
      target: { value: "weekly" },
    });
    fireEvent.change(createRegion.getByLabelText("Location"), {
      target: { value: "Home" },
    });
    fireEvent.click(createRegion.getByRole("button", { name: "Add Event" }));

    await waitFor(() => {
      const list = panel.getByRole("list", { name: "Calendar events" });
      expect(list.textContent).toContain("Family Dinner");
      expect(list.textContent).toContain("18:00–20:00");
      expect(list.textContent).toContain("Weekly");
      expect(list.textContent).toContain("Home");
    });

    // Edit the existing event and save changes.
    fireEvent.click(panel.getByRole("button", { name: "Edit Family Dinner" }));
    const editTitle = panel.getByLabelText("Event Title");
    fireEvent.change(editTitle, { target: { value: "Sunday Dinner" } });
    fireEvent.change(panel.getByLabelText("Location"), {
      target: { value: "Patio" },
    });
    fireEvent.click(panel.getByRole("button", { name: "Save Event" }));
    await waitFor(() => {
      const list = panel.getByRole("list", { name: "Calendar events" });
      expect(list.textContent).toContain("Sunday Dinner");
      expect(list.textContent).toContain("Patio");
      expect(list.textContent).not.toContain("Family Dinner");
    });

    // Add a second event, cancel delete to confirm unsaved edits stay intact,
    // then confirm deletion.
    fireEvent.click(panel.getByRole("button", { name: "New Event" }));
    const secondCreate = within(
      await panel.findByRole("region", { name: "New event" }),
    );
    fireEvent.change(secondCreate.getByLabelText("Event Title"), {
      target: { value: "Cancel Me" },
    });
    fireEvent.change(secondCreate.getByLabelText("Start Date"), {
      target: { value: "2027-03-20" },
    });
    fireEvent.click(secondCreate.getByRole("button", { name: "Add Event" }));
    await panel.findByRole("button", { name: "Edit Cancel Me" });

    fireEvent.click(panel.getByRole("button", { name: "Edit Cancel Me" }));
    fireEvent.change(panel.getByLabelText("Location"), {
      target: { value: "Unsaved Draft Location" },
    });
    fireEvent.click(panel.getByRole("button", { name: "Delete" }));
    const firstDialog = within(
      await within(view.baseElement).findByRole("dialog", {
        name: "Delete event?",
      }),
    );
    fireEvent.click(firstDialog.getByRole("button", { name: "Cancel" }));
    const locationInput = panel.getByLabelText("Location");
    if (!(locationInput instanceof HTMLInputElement)) {
      throw new Error("Expected Location input.");
    }
    expect(locationInput.value).toBe("Unsaved Draft Location");

    fireEvent.click(panel.getByRole("button", { name: "Delete" }));
    const dialog = within(
      await within(view.baseElement).findByRole("dialog", {
        name: "Delete event?",
      }),
    );
    fireEvent.click(dialog.getByRole("button", { name: "Delete" }));
    await waitFor(() =>
      expect(
        panel.queryByRole("button", { name: "Edit Cancel Me" }),
      ).toBeNull(),
    );

    await waitFor(() =>
      expect(hasPendingLocalDocumentWrites(sdk().domainScope)).toBe(false),
    );
    await waitForPersistedPaneLocalIdentity(localIdentityNamespace);
    view.unmount();
    await waitFor(
      () =>
        expect(storage.workers.every((worker) => worker.terminated)).toBe(true),
      { timeout: PANE_ASYNC_TEST_TIMEOUT_MS },
    );

    const reopened = renderPane({ hostConfig });
    await waitFor(
      () =>
        expect(getPaneStatusText(reopened)).toMatch(/sqlite worker:\s*ready/u),
      { timeout: PANE_ASYNC_TEST_TIMEOUT_MS },
    );
    const restarted = await openExplorer(reopened);
    fireEvent.click(
      await within(restarted).findByRole("button", { name: "Household" }),
    );
    const restored = within(restarted);
    await waitFor(() => {
      const list = restored.getByRole("list", { name: "Calendar events" });
      expect(list.textContent).toContain("Sunday Dinner");
      expect(list.textContent).toContain("Patio");
      expect(list.textContent).toContain("Weekly");
      expect(list.textContent).not.toContain("Cancel Me");
    });

    // Opening History previews the calendar in read-only (locked) mode without
    // write controls.
    fireEvent.click(restored.getByRole("button", { name: "History" }));
    await waitFor(() => {
      expect(restored.queryByRole("button", { name: "New Event" })).toBeNull();
      expect(
        restored.queryByRole("button", { name: "Edit Sunday Dinner" }),
      ).toBeNull();
      const list = restored.getByRole("list", { name: "Calendar events" });
      expect(list.textContent).toContain("Sunday Dinner");
    });
  },
  PANE_ASYNC_TEST_TIMEOUT_MS,
);
