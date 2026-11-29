import { expect, test } from "bun:test";
import {
  initialTodoListViewState,
  type TodoListViewEvent,
  type TodoListViewState,
  transitionTodoListView,
} from "./todoListViewMachine";

const BROWSING: TodoListViewState = { status: "browsing" };
const LOCKED: TodoListViewState = { status: "locked" };
const EDITING_A: TodoListViewState = { itemId: "a", status: "editing" };
const DELETING_A: TodoListViewState = {
  itemId: "a",
  status: "confirming-delete",
};
const CLEARING: TodoListViewState = { status: "confirming-clear" };

const open = (itemId: string): TodoListViewEvent => ({
  itemId,
  type: "edit-opened",
});
const deleteA: TodoListViewEvent = { itemId: "a", type: "delete-requested" };
const clear: TodoListViewEvent = { count: 3, type: "clear-requested" };
const settled: TodoListViewEvent = { type: "confirmation-settled" };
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
const nothingCompleted: TodoListViewEvent = {
  completedCount: 0,
  itemIds: new Set(["a"]),
  type: "items-changed",
};

test("the view starts locked without write access", () => {
  expect(initialTodoListViewState(true)).toEqual(BROWSING);
  expect(initialTodoListViewState(false)).toEqual(LOCKED);
});

test("legal transitions follow the table", () => {
  const cases: Array<
    [TodoListViewState, TodoListViewEvent, TodoListViewState]
  > = [
    [LOCKED, access(true), BROWSING],
    [BROWSING, open("a"), EDITING_A],
    [EDITING_A, open("b"), { itemId: "b", status: "editing" }],
    [EDITING_A, closed, BROWSING],
    [BROWSING, deleteA, DELETING_A],
    [EDITING_A, deleteA, DELETING_A],
    [BROWSING, clear, CLEARING],
    [EDITING_A, clear, CLEARING],
    [DELETING_A, settled, BROWSING],
    [CLEARING, settled, BROWSING],
    [EDITING_A, items("b"), BROWSING],
    [DELETING_A, items("b"), BROWSING],
    [CLEARING, nothingCompleted, BROWSING],
    [BROWSING, access(false), LOCKED],
    [EDITING_A, access(false), LOCKED],
    [DELETING_A, access(false), LOCKED],
    [CLEARING, access(false), LOCKED],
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
    [BROWSING, settled],
    [BROWSING, access(true)],
    [BROWSING, items()],
    [EDITING_A, open("a")],
    [EDITING_A, settled],
    [EDITING_A, items("a")],
    // A confirmation holds the list behind it inert.
    [DELETING_A, open("b")],
    [DELETING_A, clear],
    [DELETING_A, closed],
    [DELETING_A, items("a")],
    [CLEARING, open("a")],
    [CLEARING, deleteA],
    [CLEARING, items()],
    [EDITING_A, nothingCompleted],
    [DELETING_A, nothingCompleted],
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
