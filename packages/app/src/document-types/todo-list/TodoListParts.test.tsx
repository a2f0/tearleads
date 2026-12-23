import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { useState } from "react";
import { rowWritersByPeer } from "../../../test/helpers/rowWriters";
import type { TodoRowContext } from "./TodoItemRow";
import { TodoListProgress, TodoListSections } from "./TodoListParts";
import { todoModel, todoRow } from "./todoRows.testUtils";

afterEach(() => cleanup());

function createRowContext(
  canWrite: boolean,
  overrides?: Partial<TodoRowContext>,
): TodoRowContext {
  return {
    canWrite,
    editingItemId: null,
    labelFor: (userId) => userId,
    manualOrder: true,
    onCloseEditor: () => undefined,
    onMove: () => undefined,
    onOpen: () => undefined,
    onToggle: () => undefined,
    renderEditor: () => null,
    resolveRowWriter: rowWritersByPeer({}),
    today: "2026-11-30",
    ...overrides,
  };
}

test("progress shows overdue count while open items remain and celebrates completion", () => {
  const partial = render(
    <TodoListProgress completed={1} overdue={2} total={4} />,
  );
  expect(partial.getByText("1 of 4 done")).toBeTruthy();
  expect(partial.getByText("2 overdue")).toBeTruthy();
  cleanup();

  const complete = render(
    <TodoListProgress completed={4} overdue={0} total={4} />,
  );
  expect(complete.getByText("All 4 done")).toBeTruthy();
});

test("read-only rows render selectable text and full multi-line notes without edit buttons", () => {
  const model = todoModel([
    todoRow("a", {
      notes: "Line one\nLine two\nLine three",
      order: "G",
      text: "Check emergency kit",
    }),
  ]);
  const view = render(
    <TodoListSections
      context={createRowContext(false)}
      doneExpanded
      doneNodes={model.done}
      mineOnly={false}
      onShowAll={() => undefined}
      onToggleDone={() => undefined}
      openNodes={model.open}
      totalCount={model.totalCount}
    />,
  );
  expect(
    view.queryByRole("button", { name: "Check emergency kit" }),
  ).toBeNull();
  expect(view.getByText("Check emergency kit")).toBeTruthy();
  expect(view.getByText(/Line one\s+Line two\s+Line three/u)).toBeTruthy();
});

test("an empty 'Assigned to me' filter offers a one-tap reset to show all items", () => {
  const onShowAll = mock(() => {});
  const view = render(
    <TodoListSections
      context={createRowContext(true)}
      doneExpanded
      doneNodes={[]}
      mineOnly
      onShowAll={onShowAll}
      onToggleDone={() => undefined}
      openNodes={[]}
      totalCount={3}
    />,
  );
  expect(view.getByText("Nothing open is assigned to you")).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "Show all items" }));
  expect(onShowAll).toHaveBeenCalledTimes(1);
});

test("Done toggle sets aria-controls only while the panel is mounted", () => {
  const model = todoModel([
    todoRow("a", {
      completedAt: "2026-11-30T12:00:00.000Z",
      order: "G",
      text: "Done task",
    }),
  ]);
  function Harness() {
    const [expanded, setExpanded] = useState(true);
    return (
      <TodoListSections
        context={createRowContext(true)}
        doneExpanded={expanded}
        doneNodes={model.done}
        mineOnly={false}
        onShowAll={() => undefined}
        onToggleDone={setExpanded}
        openNodes={model.open}
        totalCount={model.totalCount}
      />
    );
  }
  const view = render(<Harness />);
  const toggle = view.getByRole("button", { name: "Done (1)" });
  expect(toggle.getAttribute("aria-controls")).toBeTruthy();

  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-controls")).toBeNull();
});

test("closing an inline editor or moving with Alt+Arrow restores focus to the item trigger", async () => {
  const onMove = mock(() => {});
  function Harness() {
    const [editingItemId, setEditingItemId] = useState<string | null>("a");
    const model = todoModel([
      todoRow("a", { order: "G", text: "First item" }),
      todoRow("b", { order: "V", text: "Second item" }),
    ]);
    return (
      <TodoListSections
        context={createRowContext(true, {
          editingItemId,
          onCloseEditor: () => setEditingItemId(null),
          onMove,
          onOpen: setEditingItemId,
          renderEditor: (_item, editorId, onClose) => (
            <section aria-label="Editor" id={editorId}>
              <button onClick={onClose} type="button">
                Close editor
              </button>
            </section>
          ),
        })}
        doneExpanded
        doneNodes={model.done}
        mineOnly={false}
        onShowAll={() => undefined}
        onToggleDone={() => undefined}
        openNodes={model.open}
        totalCount={model.totalCount}
      />
    );
  }
  const view = render(<Harness />);
  const closeBtn = view.getByRole("button", { name: "Close editor" });
  closeBtn.focus();
  fireEvent.click(closeBtn);
  const firstTrigger = view.getByRole("button", { name: "First item" });
  await waitFor(() => expect(document.activeElement).toBe(firstTrigger));

  const secondTrigger = view.getByRole("button", { name: "Second item" });
  fireEvent.keyDown(secondTrigger, { altKey: true, key: "ArrowUp" });
  expect(onMove).toHaveBeenCalledWith("b", -1);
  await waitFor(() => expect(document.activeElement).toBe(secondTrigger));
});
