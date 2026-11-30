import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render } from "@testing-library/react";
import type { TodoRowContext } from "./TodoItemRow";
import { TodoListProgress, TodoListSections } from "./TodoListParts";
import { todoModel, todoRow } from "./todoRows.testUtils";

afterEach(() => cleanup());

function createRowContext(canWrite: boolean): TodoRowContext {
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
    resolveRowWriter: () => null,
    today: "2026-11-30",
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
      canClear={false}
      context={createRowContext(false)}
      doneExpanded
      doneNodes={model.done}
      mineOnly={false}
      onClear={() => undefined}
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
      canClear={false}
      context={createRowContext(true)}
      doneExpanded
      doneNodes={[]}
      mineOnly
      onClear={() => undefined}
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
