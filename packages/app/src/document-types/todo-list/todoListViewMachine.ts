/**
 * What the to-do list view is doing besides showing the list.
 *
 * - `locked`: the document cannot be written; nothing can be opened.
 * - `browsing`: writable, showing the list.
 * - `editing`: one item's detail editor is open.
 * - `confirming-delete`: asking before removing an item and its subtasks;
 *   remembers any open item editor (`returnItemId`) so cancelling returns to it
 *   without tearing down the open editor behind the modal.
 * - `confirming-clear`: asking before removing every completed item; remembers
 *   any open item editor (`returnItemId`) so cancelling or clearing while
 *   editing an unremoved item preserves it.
 *
 * | state \ event     | edit-opened | edit-closed | delete-requested  | clear-requested  | confirmation-cancelled  | confirmation-confirmed  | items-changed                                                    | write access gained | write access lost |
 * | ----------------- | ----------- | ----------- | ----------------- | ---------------- | ----------------------- | ----------------------- | ---------------------------------------------------------------- | ------------------- | ----------------- |
 * | locked            | (same)      | (same)      | (same)            | (same)           | (same)                  | (same)                  | (same)                                                           | browsing            | (same)            |
 * | browsing          | editing     | (same)      | confirming-delete | confirming-clear | (same)                  | (same)                  | (same)                                                           | (same)              | locked            |
 * | editing           | editing     | browsing    | confirming-delete | confirming-clear | (same)                  | (same)                  | browsing if the item is gone                                     | (same)              | locked            |
 * | confirming-delete | (same)      | (same)      | (same)            | (same)           | editing or browsing     | editing or browsing     | editing/browsing if target gone; drops missing `returnItemId`    | (same)              | locked            |
 * | confirming-clear  | (same)      | (same)      | (same)            | (same)           | editing or browsing     | editing or browsing     | editing/browsing if 0 done; drops missing `returnItemId`         | (same)              | locked            |
 */
export type TodoListViewState =
  | { readonly status: "browsing" }
  | {
      readonly returnItemId: string | null;
      readonly status: "confirming-clear";
    }
  | {
      readonly itemId: string;
      readonly returnItemId: string | null;
      readonly status: "confirming-delete";
    }
  | { readonly itemId: string; readonly status: "editing" }
  | { readonly status: "locked" };

export type TodoListViewEvent =
  | { readonly count: number; readonly type: "clear-requested" }
  | { readonly type: "confirmation-cancelled" }
  | {
      readonly removedIds?: ReadonlySet<string> | undefined;
      readonly type: "confirmation-confirmed";
    }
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
const LOCKED: TodoListViewState = { status: "locked" };

export function initialTodoListViewState(canWrite: boolean): TodoListViewState {
  return canWrite ? BROWSING : LOCKED;
}

/**
 * The item whose inline editor should render right now, kept mounted while a
 * confirmation dialog overlays it so focus restoration and unsaved subtask
 * drafts survive a cancelled confirmation.
 */
export function activeTodoEditingItemId(
  state: TodoListViewState,
): string | null {
  switch (state.status) {
    case "editing":
      return state.itemId;
    case "confirming-delete":
    case "confirming-clear":
      return state.returnItemId;
    case "browsing":
    case "locked":
      return null;
    default: {
      const unreachable: never = state;
      throw new Error(`Unknown to-do view state ${String(unreachable)}`);
    }
  }
}

// Opening an editor or a confirmation starts only from the list or an open
// editor; while a confirmation is up the list behind it is inert.
function isInteractive(state: TodoListViewState): boolean {
  return state.status === "browsing" || state.status === "editing";
}

function resumeOrBrowse(itemId: string | null): TodoListViewState {
  return itemId === null ? BROWSING : { itemId, status: "editing" };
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

function onConfirmationCancelled(state: TodoListViewState): TodoListViewState {
  if (
    state.status === "confirming-delete" ||
    state.status === "confirming-clear"
  ) {
    return resumeOrBrowse(state.returnItemId);
  }
  return state;
}

function onConfirmationConfirmed(
  state: TodoListViewState,
  removedIds: ReadonlySet<string> | undefined,
): TodoListViewState {
  if (state.status === "confirming-delete") {
    const kept =
      state.returnItemId !== null &&
      state.returnItemId !== state.itemId &&
      !removedIds?.has(state.returnItemId)
        ? state.returnItemId
        : null;
    return resumeOrBrowse(kept);
  }
  if (state.status === "confirming-clear") {
    const kept =
      state.returnItemId !== null && !removedIds?.has(state.returnItemId)
        ? state.returnItemId
        : null;
    return resumeOrBrowse(kept);
  }
  return state;
}

function keepReturnItemId(
  returnItemId: string | null,
  itemIds: ReadonlySet<string>,
): string | null {
  return returnItemId !== null && itemIds.has(returnItemId)
    ? returnItemId
    : null;
}

function onItemsChanged(
  state: TodoListViewState,
  itemIds: ReadonlySet<string>,
  completedCount: number,
): TodoListViewState {
  if (state.status === "confirming-clear") {
    const kept = keepReturnItemId(state.returnItemId, itemIds);
    if (completedCount === 0) return resumeOrBrowse(kept);
    return kept === state.returnItemId
      ? state
      : { returnItemId: null, status: "confirming-clear" };
  }
  if (state.status === "confirming-delete") {
    const kept = keepReturnItemId(state.returnItemId, itemIds);
    if (!itemIds.has(state.itemId)) return resumeOrBrowse(kept);
    return kept === state.returnItemId
      ? state
      : { ...state, returnItemId: null };
  }
  return state.status === "editing" && !itemIds.has(state.itemId)
    ? BROWSING
    : state;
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
      if (!isInteractive(state)) return state;
      return {
        itemId: event.itemId,
        returnItemId: state.status === "editing" ? state.itemId : null,
        status: "confirming-delete",
      };
    case "clear-requested":
      if (!isInteractive(state) || event.count <= 0) return state;
      return {
        returnItemId: state.status === "editing" ? state.itemId : null,
        status: "confirming-clear",
      };
    case "confirmation-cancelled":
      return onConfirmationCancelled(state);
    case "confirmation-confirmed":
      return onConfirmationConfirmed(state, event.removedIds);
    case "items-changed":
      return onItemsChanged(state, event.itemIds, event.completedCount);
    default: {
      const unreachable: never = event;
      throw new Error(`Unknown to-do list view event ${String(unreachable)}`);
    }
  }
}
