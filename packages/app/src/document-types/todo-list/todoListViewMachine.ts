/**
 * What the to-do list view is doing besides showing the list.
 *
 * - `locked`: the document cannot be written; nothing can be opened.
 * - `browsing`: writable, showing the list.
 * - `editing`: one item's detail editor is open.
 * - `confirming-delete`: asking before removing an item and its subtasks;
 *   remembers whether that item's editor was open so cancelling returns to it
 *   without tearing down the open editor behind the modal.
 * - `confirming-clear`: asking before removing every completed item; remembers
 *   any open item editor so cancelling (or clearing while editing an open item)
 *   preserves it.
 *
 * | state \ event     | edit-opened | edit-closed | delete-requested  | clear-requested  | confirmation-cancelled  | confirmation-confirmed  | items-changed                | write access gained | write access lost |
 * | ----------------- | ----------- | ----------- | ----------------- | ---------------- | ----------------------- | ----------------------- | ---------------------------- | ------------------- | ----------------- |
 * | locked            | (same)      | (same)      | (same)            | (same)           | (same)                  | (same)                  | (same)                       | browsing            | (same)            |
 * | browsing          | editing     | (same)      | confirming-delete | confirming-clear | (same)                  | (same)                  | (same)                       | (same)              | locked            |
 * | editing           | editing     | browsing    | confirming-delete | confirming-clear | (same)                  | (same)                  | browsing if the item is gone | (same)              | locked            |
 * | confirming-delete | (same)      | (same)      | (same)            | (same)           | editing or browsing     | browsing                | browsing if the item is gone | (same)              | locked            |
 * | confirming-clear  | (same)      | (same)      | (same)            | (same)           | editing or browsing     | editing or browsing     | editing/browsing if 0 done   | (same)              | locked            |
 */
export type TodoListViewState =
  | { readonly status: "browsing" }
  | {
      readonly returnItemId: string | null;
      readonly status: "confirming-clear";
    }
  | {
      readonly itemId: string;
      readonly returnToEditing: boolean;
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
      return state.returnToEditing ? state.itemId : null;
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
  if (state.status === "confirming-delete") {
    return state.returnToEditing
      ? { itemId: state.itemId, status: "editing" }
      : BROWSING;
  }
  if (state.status === "confirming-clear") {
    return resumeOrBrowse(state.returnItemId);
  }
  return state;
}

function onConfirmationConfirmed(
  state: TodoListViewState,
  removedIds: ReadonlySet<string> | undefined,
): TodoListViewState {
  if (state.status === "confirming-delete") return BROWSING;
  if (state.status === "confirming-clear") {
    const kept =
      state.returnItemId !== null && !removedIds?.has(state.returnItemId)
        ? state.returnItemId
        : null;
    return resumeOrBrowse(kept);
  }
  return state;
}

function onItemsChanged(
  state: TodoListViewState,
  itemIds: ReadonlySet<string>,
  completedCount: number,
): TodoListViewState {
  if (state.status === "confirming-clear") {
    const keptReturnId =
      state.returnItemId !== null && itemIds.has(state.returnItemId)
        ? state.returnItemId
        : null;
    if (completedCount === 0) {
      return resumeOrBrowse(keptReturnId);
    }
    return keptReturnId === state.returnItemId
      ? state
      : { returnItemId: null, status: "confirming-clear" };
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
      if (!isInteractive(state)) return state;
      return {
        itemId: event.itemId,
        returnToEditing:
          state.status === "editing" && state.itemId === event.itemId,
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
