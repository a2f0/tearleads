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

function pickComboboxOption(
  root: HTMLElement,
  scope: ReturnType<typeof within>,
  comboboxName: string,
  optionName: string,
) {
  fireEvent.click(scope.getByRole("combobox", { name: comboboxName }));
  const listbox = within(root).getByRole("listbox");
  fireEvent.click(within(listbox).getByRole("option", { name: optionName }));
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
    // An empty list hides sort/filter chrome and shows the empty state.
    expect(panel.queryByRole("combobox", { name: "Sort" })).toBeNull();
    expect(panel.getByText("No items yet")).toBeTruthy();

    fireEvent.change(listName, { target: { value: "Weekend errands" } });
    await waitFor(() => expect(listName.value).toBe("Weekend errands"));

    await addItem(panel, "Buy milk");
    await addItem(panel, "Fix bike");
    expect(panel.getByRole("combobox", { name: "Sort" })).toBeTruthy();

    fireEvent.click(panel.getByRole("checkbox", { name: "Complete Buy milk" }));
    await waitFor(() => {
      const done = panel.getByRole("list", { name: "Done items" });
      expect(within(done).getByText("Buy milk")).toBeTruthy();
    });
    // Done is ordered by completion, and a lone open item needs no move buttons.
    expect(
      panel.queryByRole("button", { name: "Move Buy milk up" }),
    ).toBeNull();
    expect(
      panel.queryByRole("button", { name: "Move Fix bike up" }),
    ).toBeNull();

    fireEvent.click(panel.getByRole("button", { name: "Fix bike" }));
    const editor = within(
      await panel.findByRole("region", { name: "Edit Fix bike" }),
    );
    pickComboboxOption(view.baseElement, editor, "Priority", "High");
    pickComboboxOption(view.baseElement, editor, "Repeat", "Weekly");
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
  "a signed-out to-do list hides team chrome, preserves open editors on cancel, and moves, nests, deletes, and clears items",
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
    // Signed out there is no roster and no "Assigned to me" filter clutter.
    expect(
      panel.queryByRole("checkbox", { name: "Assigned to me" }),
    ).toBeNull();

    fireEvent.click(panel.getByRole("button", { name: "Buy paint" }));
    const editor = within(
      await panel.findByRole("region", { name: "Edit Buy paint" }),
    );
    expect(editor.queryByRole("combobox", { name: "Assignee" })).toBeNull();
    fireEvent.click(editor.getByRole("button", { name: "Delete" }));
    const dialog = await within(view.baseElement).findByRole("dialog", {
      name: "Delete item?",
    });
    expect(dialog.textContent).toContain("This deletes Buy paint.");
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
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
    pickComboboxOption(
      view.baseElement,
      tilesEditor,
      "Subtask Of",
      "Call plumber",
    );
    await waitFor(() => {
      const subtasks = panel.getByRole("list", {
        name: "Subtasks of Call plumber",
      });
      expect(subtasks.textContent).toContain("Order tiles");
    });
    // Deleting the parent names it and its subtask count; cancelling keeps its editor open.
    fireEvent.click(panel.getByRole("button", { name: "Call plumber" }));
    const plumberEditor = within(
      await panel.findByRole("region", { name: "Edit Call plumber" }),
    );
    fireEvent.click(plumberEditor.getByRole("button", { name: "Delete" }));
    const parentDialog = await within(view.baseElement).findByRole("dialog", {
      name: "Delete item?",
    });
    expect(parentDialog.textContent).toContain(
      "This deletes Call plumber and its 1 subtask.",
    );
    fireEvent.click(
      within(parentDialog).getByRole("button", { name: "Cancel" }),
    );
    expect(
      panel.getByRole("region", { name: "Edit Call plumber" }),
    ).toBeTruthy();

    fireEvent.click(panel.getByRole("button", { name: "Order tiles" }));
    const nestedEditor = within(
      await panel.findByRole("region", { name: "Edit Order tiles" }),
    );
    pickComboboxOption(
      view.baseElement,
      nestedEditor,
      "Subtask Of",
      "None (top level)",
    );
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

    // Done collapses/expands, and clearing completed items keeps the open one.
    fireEvent.click(
      panel.getByRole("checkbox", { name: "Complete Call plumber" }),
    );
    await panel.findByRole("list", { name: "Done items" });
    const doneToggle = panel.getByRole("button", { name: "Done (1)" });
    fireEvent.click(doneToggle);
    expect(panel.queryByRole("list", { name: "Done items" })).toBeNull();
    fireEvent.click(doneToggle);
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

    // Clear Completed stays reachable when the only completed item is a subtask
    // of an open parent (with no top-level Done section rendered).
    fireEvent.click(panel.getByRole("button", { name: "Order tiles" }));
    const orderTilesEditor = within(
      await panel.findByRole("region", { name: "Edit Order tiles" }),
    );
    fireEvent.change(
      orderTilesEditor.getByRole("textbox", {
        name: "New subtask of Order tiles",
      }),
      { target: { value: "Pick grout" } },
    );
    fireEvent.click(
      orderTilesEditor.getByRole("button", {
        name: "Add subtask to Order tiles",
      }),
    );
    await panel.findByRole("list", { name: "Subtasks of Order tiles" });
    fireEvent.click(orderTilesEditor.getByRole("button", { name: "Done" }));

    fireEvent.click(
      panel.getByRole("checkbox", { name: "Complete Pick grout" }),
    );
    await waitFor(() =>
      expect(panel.queryByRole("list", { name: "Done items" })).toBeNull(),
    );
    fireEvent.click(
      await panel.findByRole("button", { name: "Clear Completed" }),
    );
    const subtaskClearDialog = await within(view.baseElement).findByRole(
      "dialog",
      { name: "Clear completed items?" },
    );
    expect(subtaskClearDialog.textContent).toContain(
      "This deletes 1 completed item.",
    );
    fireEvent.click(
      within(subtaskClearDialog).getByRole("button", { name: "Clear" }),
    );
    await waitFor(() =>
      expect(
        panel.queryByRole("list", { name: "Subtasks of Order tiles" }),
      ).toBeNull(),
    );
    expect(openOrder(panel)).toEqual(["Complete Order tiles"]);
  },
  PANE_ASYNC_TEST_TIMEOUT_MS,
);
