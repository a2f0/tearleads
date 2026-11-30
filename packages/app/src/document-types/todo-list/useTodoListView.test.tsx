import { afterEach, expect, test } from "bun:test";
import { act, cleanup, renderHook } from "@testing-library/react";
import { todoModel, todoRow } from "./todoRows.testUtils";
import { useTodoListView } from "./useTodoListView";

afterEach(() => cleanup());

const DONE = "2026-11-27T08:00:00.000Z";

test("an item another peer deletes closes the editor open on it", () => {
  const both = todoModel([
    todoRow("a", { order: "G", text: "Buy milk" }),
    todoRow("b", { order: "V", text: "Fix bike" }),
  ]);
  const view = renderHook((props) => useTodoListView(true, props.model), {
    initialProps: { model: both },
  });
  act(() => view.result.current[1]({ itemId: "a", type: "edit-opened" }));
  expect(view.result.current[0]).toEqual({ itemId: "a", status: "editing" });

  view.rerender({ model: todoModel([todoRow("b", { order: "V" })]) });
  expect(view.result.current[0]).toEqual({ status: "browsing" });
});

test("a clear confirmation closes once another peer clears the items, returning to any open editor", () => {
  const view = renderHook((props) => useTodoListView(true, props.model), {
    initialProps: {
      model: todoModel([
        todoRow("a", { completedAt: DONE, order: "G" }),
        todoRow("b", { order: "V", text: "Fix bike" }),
      ]),
    },
  });
  act(() => view.result.current[1]({ itemId: "b", type: "edit-opened" }));
  act(() => view.result.current[1]({ count: 1, type: "clear-requested" }));
  expect(view.result.current[0]).toEqual({
    returnItemId: "b",
    status: "confirming-clear",
  });

  view.rerender({
    model: todoModel([todoRow("b", { order: "V", text: "Fix bike" })]),
  });
  expect(view.result.current[0]).toEqual({ itemId: "b", status: "editing" });
});
