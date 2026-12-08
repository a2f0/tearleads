import { getRustDocumentProjectorClient } from "@tearleads/app-domain/utils/rustViewModels";
import { TodoListViewEventKind, TodoListViewStatus } from "@tearleads/core";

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

function encodeTodoState(state: TodoListViewState): {
  currentItemId: string;
  currentReturnItemId: string | undefined;
  status: TodoListViewStatus;
} {
  switch (state.status) {
    case "browsing":
      return {
        currentItemId: "",
        currentReturnItemId: undefined,
        status: TodoListViewStatus.BROWSING,
      };
    case "confirming-clear":
      return {
        currentItemId: "",
        currentReturnItemId: state.returnItemId ?? undefined,
        status: TodoListViewStatus.CONFIRMING_CLEAR,
      };
    case "confirming-delete":
      return {
        currentItemId: state.itemId,
        currentReturnItemId: state.returnItemId ?? undefined,
        status: TodoListViewStatus.CONFIRMING_DELETE,
      };
    case "editing":
      return {
        currentItemId: state.itemId,
        currentReturnItemId: undefined,
        status: TodoListViewStatus.EDITING,
      };
    case "locked":
      return {
        currentItemId: "",
        currentReturnItemId: undefined,
        status: TodoListViewStatus.LOCKED,
      };
    default: {
      const unreachable: never = state;
      throw new Error(`Unknown to-do view state ${String(unreachable)}`);
    }
  }
}

function currentReturnItemIdOf(state: TodoListViewState): string | null {
  return state.status === "confirming-clear" ||
    state.status === "confirming-delete"
    ? state.returnItemId
    : null;
}

function currentItemIdOf(state: TodoListViewState): string | null {
  return state.status === "editing" || state.status === "confirming-delete"
    ? state.itemId
    : null;
}

function encodeTodoEvent(
  state: TodoListViewState,
  event: TodoListViewEvent,
): {
  canWrite: boolean;
  completedCount: number;
  count: number;
  currentItemPresent: boolean;
  eventItemId: string;
  eventKind: TodoListViewEventKind;
  returnItemPresent: boolean;
  returnItemRemoved: boolean;
} {
  const base = {
    canWrite: false,
    completedCount: 0,
    count: 0,
    currentItemPresent: false,
    eventItemId: "",
    returnItemPresent: false,
    returnItemRemoved: false,
  };
  switch (event.type) {
    case "write-access-changed":
      return {
        ...base,
        canWrite: event.canWrite,
        eventKind: TodoListViewEventKind.WRITE_ACCESS_CHANGED,
      };
    case "edit-opened":
      return {
        ...base,
        eventItemId: event.itemId,
        eventKind: TodoListViewEventKind.EDIT_OPENED,
      };
    case "edit-closed":
      return { ...base, eventKind: TodoListViewEventKind.EDIT_CLOSED };
    case "delete-requested":
      return {
        ...base,
        eventItemId: event.itemId,
        eventKind: TodoListViewEventKind.DELETE_REQUESTED,
      };
    case "clear-requested":
      return {
        ...base,
        count: event.count,
        eventKind: TodoListViewEventKind.CLEAR_REQUESTED,
      };
    case "confirmation-cancelled":
      return {
        ...base,
        eventKind: TodoListViewEventKind.CONFIRMATION_CANCELLED,
      };
    case "confirmation-confirmed": {
      const returnId = currentReturnItemIdOf(state);
      return {
        ...base,
        eventKind: TodoListViewEventKind.CONFIRMATION_CONFIRMED,
        returnItemRemoved:
          returnId !== null && event.removedIds?.has(returnId) === true,
      };
    }
    case "items-changed": {
      const itemId = currentItemIdOf(state);
      const returnId = currentReturnItemIdOf(state);
      return {
        ...base,
        completedCount: event.completedCount,
        currentItemPresent: itemId !== null && event.itemIds.has(itemId),
        eventKind: TodoListViewEventKind.ITEMS_CHANGED,
        returnItemPresent: returnId !== null && event.itemIds.has(returnId),
      };
    }
    default: {
      const unreachable: never = event;
      throw new Error(`Unknown to-do list view event ${String(unreachable)}`);
    }
  }
}

function decodeTodoState(
  status: TodoListViewStatus,
  itemId: string,
  returnItemId: string | undefined,
): TodoListViewState {
  switch (status) {
    case TodoListViewStatus.BROWSING:
      return BROWSING;
    case TodoListViewStatus.CONFIRMING_CLEAR:
      return {
        returnItemId: returnItemId ?? null,
        status: "confirming-clear",
      };
    case TodoListViewStatus.CONFIRMING_DELETE:
      return {
        itemId,
        returnItemId: returnItemId ?? null,
        status: "confirming-delete",
      };
    case TodoListViewStatus.EDITING:
      return { itemId, status: "editing" };
    case TodoListViewStatus.LOCKED:
      return LOCKED;
    default:
      throw new Error(`Unexpected to-do list view status: ${status}`);
  }
}

/**
 * Pure transition backed by `tearleads-viewmodels`; events that change nothing
 * return the same state.
 */
export function transitionTodoListView(
  state: TodoListViewState,
  event: TodoListViewEvent,
): TodoListViewState {
  const encodedState = encodeTodoState(state);
  const encodedEvent = encodeTodoEvent(state, event);
  const response = getRustDocumentProjectorClient().transitionTodoListView({
    ...encodedState,
    ...encodedEvent,
  });
  if (!response.changed) {
    return state;
  }
  return decodeTodoState(
    response.status,
    response.itemId,
    response.returnItemId,
  );
}
