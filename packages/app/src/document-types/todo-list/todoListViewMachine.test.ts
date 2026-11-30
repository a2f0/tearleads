import { expect, test } from "bun:test";
import {
  activeTodoEditingItemId,
  initialTodoListViewState,
  type TodoListViewEvent,
  type TodoListViewState,
  transitionTodoListView,
} from "./todoListViewMachine";

const BROWSING: TodoListViewState = { status: "browsing" };
const LOCKED: TodoListViewState = { status: "locked" };
const EDITING_A: TodoListViewState = { itemId: "a", status: "editing" };
const EDITING_B: TodoListViewState = { itemId: "b", status: "editing" };
const DELETING_A_FROM_BROWSE: TodoListViewState = {
  itemId: "a",
  returnItemId: null,
  status: "confirming-delete",
};
const DELETING_A_FROM_EDIT_A: TodoListViewState = {
  itemId: "a",
  returnItemId: "a",
  status: "confirming-delete",
};
const DELETING_A_FROM_EDIT_B: TodoListViewState = {
  itemId: "a",
  returnItemId: "b",
  status: "confirming-delete",
};
const CLEARING_FROM_BROWSE: TodoListViewState = {
  returnItemId: null,
  status: "confirming-clear",
};
const CLEARING_FROM_EDIT_A: TodoListViewState = {
  returnItemId: "a",
  status: "confirming-clear",
};

const open = (itemId: string): TodoListViewEvent => ({
  itemId,
  type: "edit-opened",
});
const deleteA: TodoListViewEvent = { itemId: "a", type: "delete-requested" };
const clear: TodoListViewEvent = { count: 3, type: "clear-requested" };
const cancelled: TodoListViewEvent = { type: "confirmation-cancelled" };
const confirmed: TodoListViewEvent = { type: "confirmation-confirmed" };
const closed: TodoListViewEvent = { type: "edit-closed" };
const access = (canWrite: boolean): TodoListViewEvent => ({
  canWrite,
  type: "write-access-changed",
});
// One item stays completed unless a case says otherwise.
const items = (...ids: string[]): TodoListViewEvent => ({
  completedCount: 1,
  itemIds: new Set(ids),
  type: "items-changed",
});
const nothingCompleted = (...ids: string[]): TodoListViewEvent => ({
  completedCount: 0,
  itemIds: new Set(ids),
  type: "items-changed",
});

test("the view starts locked without write access", () => {
  expect(initialTodoListViewState(true)).toEqual(BROWSING);
  expect(initialTodoListViewState(false)).toEqual(LOCKED);
});

test("activeTodoEditingItemId keeps the open editor mounted across confirmations", () => {
  expect(activeTodoEditingItemId(LOCKED)).toBeNull();
  expect(activeTodoEditingItemId(BROWSING)).toBeNull();
  expect(activeTodoEditingItemId(EDITING_A)).toBe("a");
  expect(activeTodoEditingItemId(DELETING_A_FROM_BROWSE)).toBeNull();
  expect(activeTodoEditingItemId(DELETING_A_FROM_EDIT_A)).toBe("a");
  expect(activeTodoEditingItemId(DELETING_A_FROM_EDIT_B)).toBe("b");
  expect(activeTodoEditingItemId(CLEARING_FROM_BROWSE)).toBeNull();
  expect(activeTodoEditingItemId(CLEARING_FROM_EDIT_A)).toBe("a");
});

test("legal transitions follow the table and preserve open editors on cancel", () => {
  const cases: Array<
    [TodoListViewState, TodoListViewEvent, TodoListViewState]
  > = [
    [LOCKED, access(true), BROWSING],
    [BROWSING, open("a"), EDITING_A],
    [EDITING_A, open("b"), EDITING_B],
    [EDITING_A, closed, BROWSING],
    [BROWSING, deleteA, DELETING_A_FROM_BROWSE],
    [EDITING_A, deleteA, DELETING_A_FROM_EDIT_A],
    [EDITING_B, deleteA, DELETING_A_FROM_EDIT_B],
    [BROWSING, clear, CLEARING_FROM_BROWSE],
    [EDITING_A, clear, CLEARING_FROM_EDIT_A],
    [DELETING_A_FROM_BROWSE, cancelled, BROWSING],
    [DELETING_A_FROM_EDIT_A, cancelled, EDITING_A],
    [DELETING_A_FROM_EDIT_B, cancelled, EDITING_B],
    [DELETING_A_FROM_BROWSE, confirmed, BROWSING],
    [DELETING_A_FROM_EDIT_A, confirmed, BROWSING],
    [DELETING_A_FROM_EDIT_B, confirmed, EDITING_B],
    [
      DELETING_A_FROM_EDIT_B,
      { removedIds: new Set(["a", "b"]), type: "confirmation-confirmed" },
      BROWSING,
    ],
    [CLEARING_FROM_BROWSE, cancelled, BROWSING],
    [CLEARING_FROM_EDIT_A, cancelled, EDITING_A],
    [CLEARING_FROM_BROWSE, confirmed, BROWSING],
    [CLEARING_FROM_EDIT_A, confirmed, EDITING_A],
    [
      CLEARING_FROM_EDIT_A,
      { removedIds: new Set(["a"]), type: "confirmation-confirmed" },
      BROWSING,
    ],
    [EDITING_A, items("b"), BROWSING],
    [DELETING_A_FROM_EDIT_A, items("b"), BROWSING],
    [DELETING_A_FROM_EDIT_B, items("b"), EDITING_B],
    [DELETING_A_FROM_EDIT_B, items("a"), DELETING_A_FROM_BROWSE],
    [CLEARING_FROM_BROWSE, nothingCompleted("a"), BROWSING],
    [CLEARING_FROM_EDIT_A, nothingCompleted("a"), EDITING_A],
    [CLEARING_FROM_EDIT_A, nothingCompleted("b"), BROWSING],
    [CLEARING_FROM_EDIT_A, items("b"), CLEARING_FROM_BROWSE],
    [BROWSING, access(false), LOCKED],
    [EDITING_A, access(false), LOCKED],
    [DELETING_A_FROM_EDIT_A, access(false), LOCKED],
    [CLEARING_FROM_EDIT_A, access(false), LOCKED],
  ];
  for (const [state, event, next] of cases) {
    expect(transitionTodoListView(state, event)).toEqual(next);
  }
});

test("events that do not apply leave the state as it is", () => {
  const ignored: Array<[TodoListViewState, TodoListViewEvent]> = [
    [LOCKED, open("a")],
    [LOCKED, deleteA],
    [LOCKED, clear],
    [LOCKED, access(false)],
    [BROWSING, closed],
    [BROWSING, cancelled],
    [BROWSING, confirmed],
    [BROWSING, access(true)],
    [BROWSING, items()],
    [EDITING_A, open("a")],
    [EDITING_A, cancelled],
    [EDITING_A, confirmed],
    [EDITING_A, items("a")],
    // A confirmation holds the list behind it inert.
    [DELETING_A_FROM_EDIT_A, open("b")],
    [DELETING_A_FROM_EDIT_A, clear],
    [DELETING_A_FROM_EDIT_A, closed],
    [DELETING_A_FROM_EDIT_A, items("a")],
    [CLEARING_FROM_EDIT_A, open("b")],
    [CLEARING_FROM_EDIT_A, deleteA],
    [CLEARING_FROM_EDIT_A, items("a")],
    [EDITING_A, nothingCompleted("a")],
    [DELETING_A_FROM_EDIT_A, nothingCompleted("a")],
  ];
  for (const [state, event] of ignored) {
    expect(transitionTodoListView(state, event)).toBe(state);
  }
});

test("clearing nothing does not ask", () => {
  expect(
    transitionTodoListView(BROWSING, { count: 0, type: "clear-requested" }),
  ).toBe(BROWSING);
});
