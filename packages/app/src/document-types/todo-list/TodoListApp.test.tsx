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

async function addItem(panel: ReturnType<typeof within>, text: string) {
  const input = await waitFor(() => {
    const control = panel.getByRole("textbox", { name: "New item" });
    expect(control).toBeInstanceOf(HTMLInputElement);
    expect((control as HTMLInputElement).disabled).toBe(false);
    return control;
  });
  fireEvent.change(input, { target: { value: text } });
  fireEvent.click(panel.getByRole("button", { name: "Add item" }));
  await panel.findByRole("button", { name: text });
}

/** Open items top to bottom, subtasks included, by their checkbox names. */
function openOrder(panel: ReturnType<typeof within>): string[] {
  const open = within(panel.getByRole("list", { name: "Open items" }));
  return open
    .getAllByRole("checkbox")
    .map((checkbox) => checkbox.getAttribute("aria-label") ?? "");
}

test(
  "Explorer keeps a to-do list's items, completions, and subtasks across a restart",
  async () => {
    const storage = createPersistedPaneStorage();
    const localIdentityNamespace = "todo-list-reopen";
    const hostConfig = createTestHostConfig({
      localIdentityNamespace,
    }).withOverrides({ createSQLiteRuntime: storage.createRuntime });
    const { view, sdk } = renderLifecyclePane(hostConfig);
    await generateIdentityAndWaitForDb(view);
    const explorer = await openExplorer(view);
    const panel = within(explorer);
    await openExplorerNewStructuredDocumentRoute(explorer);
    fireEvent.click(panel.getByRole("button", { name: "To-Do List" }));

    const listName = await waitFor(() => {
      const control = panel.getByRole<HTMLInputElement>("textbox", {
        name: "List Name",
      });
      expect(control.disabled).toBe(false);
      return control;
    });
    fireEvent.change(listName, { target: { value: "Weekend errands" } });
    await waitFor(() => expect(listName.value).toBe("Weekend errands"));

    await addItem(panel, "Buy milk");
    await addItem(panel, "Fix bike");
    fireEvent.click(panel.getByRole("checkbox", { name: "Complete Buy milk" }));
    await waitFor(() => {
      const done = panel.getByRole("list", { name: "Done items" });
      expect(within(done).getByText("Buy milk")).toBeTruthy();
    });
    // Done is ordered by completion, so its items have no move controls.
    expect(
      panel.queryByRole("button", { name: "Move Buy milk up" }),
    ).toBeNull();
    expect(
      panel.getByRole("button", { name: "Move Fix bike up" }),
    ).toBeTruthy();

    fireEvent.click(panel.getByRole("button", { name: "Fix bike" }));
    const editor = within(
      await panel.findByRole("region", { name: "Edit Fix bike" }),
    );
    fireEvent.change(editor.getByLabelText("Priority"), {
      target: { value: "high" },
    });
    fireEvent.change(editor.getByLabelText("Repeat"), {
      target: { value: "weekly" },
    });
    fireEvent.change(
      editor.getByRole("textbox", { name: "New subtask of Fix bike" }),
      { target: { value: "Patch tube" } },
    );
    fireEvent.click(
      editor.getByRole("button", { name: "Add subtask to Fix bike" }),
    );
    await panel.findByRole("list", { name: "Subtasks of Fix bike" });
    fireEvent.click(editor.getByRole("button", { name: "Done" }));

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
      await within(restarted).findByRole("button", {
        name: "Weekend errands",
      }),
    );
    const restored = within(restarted);
    await waitFor(() => {
      const open = restored.getByRole("list", { name: "Open items" });
      expect(open.textContent).toContain("Fix bike");
      expect(open.textContent).toContain("High priority");
      expect(open.textContent).toContain("Repeats weekly");
      expect(open.textContent).toContain("0/1 subtasks");
      const subtasks = restored.getByRole("list", {
        name: "Subtasks of Fix bike",
      });
      expect(subtasks.textContent).toContain("Patch tube");
      const done = restored.getByRole("list", { name: "Done items" });
      expect(done.textContent).toContain("Buy milk");
      expect(done.textContent).toContain("Completed");
    });
  },
  PANE_ASYNC_TEST_TIMEOUT_MS,
);

test(
  "a signed-out to-do list cannot assign, and moves, nests, deletes, and clears items",
  async () => {
    const { view } = renderLifecyclePane(
      createTestHostConfig({ localIdentityNamespace: "todo-list-delete" }),
    );
    await generateIdentityAndWaitForDb(view);
    const explorer = await openExplorer(view);
    const panel = within(explorer);
    await openExplorerNewStructuredDocumentRoute(explorer);
    fireEvent.click(panel.getByRole("button", { name: "To-Do List" }));

    await addItem(panel, "Call plumber");
    await addItem(panel, "Buy paint");
    // No signed-in user means no roster and no "you" to filter by.
    expect(
      (
        panel.getByRole("checkbox", {
          name: "Assigned to me",
        }) as HTMLInputElement
      ).disabled,
    ).toBe(true);

    fireEvent.click(panel.getByRole("button", { name: "Buy paint" }));
    const editor = within(
      await panel.findByRole("region", { name: "Edit Buy paint" }),
    );
    expect(
      (editor.getByLabelText("Assignee") as HTMLSelectElement).disabled,
    ).toBe(true);
    fireEvent.click(editor.getByRole("button", { name: "Delete" }));
    const dialog = within(
      await within(view.baseElement).findByRole("dialog", {
        name: "Delete item?",
      }),
    );
    fireEvent.click(dialog.getByRole("button", { name: "Delete" }));
    await waitFor(() =>
      expect(panel.queryByRole("button", { name: "Buy paint" })).toBeNull(),
    );
    expect(panel.getByRole("button", { name: "Call plumber" })).toBeTruthy();
    expect(
      within(view.baseElement).queryByRole("dialog", { name: "Delete item?" }),
    ).toBeNull();

    // Moving: Alt+Arrow on the item, then its move button.
    await addItem(panel, "Order tiles");
    fireEvent.keyDown(panel.getByRole("button", { name: "Order tiles" }), {
      altKey: true,
      key: "ArrowUp",
    });
    await waitFor(() =>
      expect(openOrder(panel)).toEqual([
        "Complete Order tiles",
        "Complete Call plumber",
      ]),
    );
    fireEvent.click(
      panel.getByRole("button", { name: "Move Order tiles down" }),
    );
    await waitFor(() =>
      expect(openOrder(panel)).toEqual([
        "Complete Call plumber",
        "Complete Order tiles",
      ]),
    );

    // Nesting through "Subtask Of", then back to the top level.
    fireEvent.click(panel.getByRole("button", { name: "Order tiles" }));
    const tilesEditor = within(
      await panel.findByRole("region", { name: "Edit Order tiles" }),
    );
    const parentSelect = tilesEditor.getByLabelText("Subtask Of");
    const plumberOption = within(parentSelect).getByRole<HTMLOptionElement>(
      "option",
      { name: "Call plumber" },
    );
    fireEvent.change(parentSelect, { target: { value: plumberOption.value } });
    await waitFor(() => {
      const subtasks = panel.getByRole("list", {
        name: "Subtasks of Call plumber",
      });
      expect(subtasks.textContent).toContain("Order tiles");
    });
    // Deleting the parent would take its subtask too, and says so.
    fireEvent.click(panel.getByRole("button", { name: "Call plumber" }));
    const plumberEditor = within(
      await panel.findByRole("region", { name: "Edit Call plumber" }),
    );
    fireEvent.click(plumberEditor.getByRole("button", { name: "Delete" }));
    const parentDialog = await within(view.baseElement).findByRole("dialog", {
      name: "Delete item?",
    });
    expect(parentDialog.textContent).toContain(
      "This deletes the item and its 1 subtask.",
    );
    fireEvent.click(
      within(parentDialog).getByRole("button", { name: "Cancel" }),
    );

    fireEvent.click(panel.getByRole("button", { name: "Order tiles" }));
    const nestedEditor = within(
      await panel.findByRole("region", { name: "Edit Order tiles" }),
    );
    fireEvent.change(nestedEditor.getByLabelText("Subtask Of"), {
      target: { value: "" },
    });
    await waitFor(() =>
      expect(
        panel.queryByRole("list", { name: "Subtasks of Call plumber" }),
      ).toBeNull(),
    );
    fireEvent.click(
      within(
        await panel.findByRole("region", { name: "Edit Order tiles" }),
      ).getByRole("button", { name: "Done" }),
    );

    // Clearing completed items keeps the open one.
    fireEvent.click(
      panel.getByRole("checkbox", { name: "Complete Call plumber" }),
    );
    await panel.findByRole("list", { name: "Done items" });
    fireEvent.click(panel.getByRole("button", { name: "Clear Completed" }));
    const clearDialog = await within(view.baseElement).findByRole("dialog", {
      name: "Clear completed items?",
    });
    expect(clearDialog.textContent).toContain("This deletes 1 completed item.");
    fireEvent.click(within(clearDialog).getByRole("button", { name: "Clear" }));
    await waitFor(() =>
      expect(panel.queryByRole("button", { name: "Call plumber" })).toBeNull(),
    );
    expect(openOrder(panel)).toEqual(["Complete Order tiles"]);
  },
  PANE_ASYNC_TEST_TIMEOUT_MS,
);
