/**
 * What the to-do list view is doing besides showing the list.
 *
 * - `locked`: the document cannot be written; nothing can be opened.
 * - `browsing`: writable, showing the list.
 * - `editing`: one item's detail editor is open.
 * - `confirming-delete`: asking before removing an item and its subtasks.
 * - `confirming-clear`: asking before removing every completed item.
 *
 * One editor or confirmation at a time is the point: an item can never be
 * open in the editor while a confirmation for another is up, and an item
 * deleted by another peer closes whatever pointed at it. A confirmation reads
 * its counts from the live list, so what it says is what confirming removes
 * even after another peer changes the list behind it, and a clear
 * confirmation closes once nothing is left to clear.
 *
 * | state \ event     | edit-opened | edit-closed | delete-requested  | clear-requested  | confirmation-settled | items-changed                | write access gained | write access lost |
 * | ----------------- | ----------- | ----------- | ----------------- | ---------------- | -------------------- | ---------------------------- | ------------------- | ----------------- |
 * | locked            | (same)      | (same)      | (same)            | (same)           | (same)               | (same)                       | browsing            | (same)            |
 * | browsing          | editing     | (same)      | confirming-delete | confirming-clear | (same)               | (same)                       | (same)              | locked            |
 * | editing           | editing     | browsing    | confirming-delete | confirming-clear | (same)               | browsing if the item is gone | (same)              | locked            |
 * | confirming-delete | (same)      | (same)      | (same)            | (same)           | browsing             | browsing if the item is gone | (same)              | locked            |
 * | confirming-clear  | (same)      | (same)      | (same)            | (same)           | browsing             | browsing if none completed   | (same)              | locked            |
 */
export type TodoListViewState =
  | { readonly status: "browsing" }
  | { readonly status: "confirming-clear" }
  | { readonly itemId: string; readonly status: "confirming-delete" }
  | { readonly itemId: string; readonly status: "editing" }
  | { readonly status: "locked" };

export type TodoListViewEvent =
  | { readonly count: number; readonly type: "clear-requested" }
  | { readonly type: "confirmation-settled" }
  | { readonly itemId: string; readonly type: "delete-requested" }
  | { readonly type: "edit-closed" }
  | { readonly itemId: string; readonly type: "edit-opened" }
  | {
      readonly completedCount: number;
      readonly itemIds: ReadonlySet<string>;
      readonly type: "items-changed";
    }
  | { readonly canWrite: boolean; readonly type: "write-access-changed" };

const BROWSING: TodoListViewState = { status: "browsing" };
const CLEARING: TodoListViewState = { status: "confirming-clear" };
const LOCKED: TodoListViewState = { status: "locked" };

export function initialTodoListViewState(canWrite: boolean): TodoListViewState {
  return canWrite ? BROWSING : LOCKED;
}

function isConfirming(state: TodoListViewState): boolean {
  return (
    state.status === "confirming-delete" || state.status === "confirming-clear"
  );
}

// Opening an editor or a confirmation starts only from the list or an open
// editor; while a confirmation is up the list behind it is inert.
function isInteractive(state: TodoListViewState): boolean {
  return state.status === "browsing" || state.status === "editing";
}

function onWriteAccessChanged(
  state: TodoListViewState,
  canWrite: boolean,
): TodoListViewState {
  if (!canWrite) return state.status === "locked" ? state : LOCKED;
  return state.status === "locked" ? BROWSING : state;
}

function onEditOpened(
  state: TodoListViewState,
  itemId: string,
): TodoListViewState {
  if (!isInteractive(state)) return state;
  return state.status === "editing" && state.itemId === itemId
    ? state
    : { itemId, status: "editing" };
}

function onItemsChanged(
  state: TodoListViewState,
  itemIds: ReadonlySet<string>,
  completedCount: number,
): TodoListViewState {
  if (state.status === "confirming-clear") {
    return completedCount === 0 ? BROWSING : state;
  }
  const target =
    state.status === "editing" || state.status === "confirming-delete"
      ? state.itemId
      : null;
  return target !== null && !itemIds.has(target) ? BROWSING : state;
}

/** Pure transition; events that change nothing return the same state. */
export function transitionTodoListView(
  state: TodoListViewState,
  event: TodoListViewEvent,
): TodoListViewState {
  switch (event.type) {
    case "write-access-changed":
      return onWriteAccessChanged(state, event.canWrite);
    case "edit-opened":
      return onEditOpened(state, event.itemId);
    case "edit-closed":
      return state.status === "editing" ? BROWSING : state;
    case "delete-requested":
      return isInteractive(state)
        ? { itemId: event.itemId, status: "confirming-delete" }
        : state;
    case "clear-requested":
      return isInteractive(state) && event.count > 0 ? CLEARING : state;
    case "confirmation-settled":
      return isConfirming(state) ? BROWSING : state;
    case "items-changed":
      return onItemsChanged(state, event.itemIds, event.completedCount);
    default: {
      const unreachable: never = event;
      throw new Error(`Unknown to-do list view event ${String(unreachable)}`);
    }
  }
}
