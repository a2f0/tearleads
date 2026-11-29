import { useEffect, useReducer } from "react";
import type { TodoListModel } from "./todoItems";
import {
  initialTodoListViewState,
  transitionTodoListView,
} from "./todoListViewMachine";

/**
 * The view machine, fed write access first (so a render that grants access
 * and opens an item resolves to editing) and then the current items, so an
 * item another peer deleted closes the editor or confirmation pointing at it,
 * and a clear confirmation closes once nothing is left to clear.
 */
export function useTodoListView(canWrite: boolean, model: TodoListModel) {
  const [view, dispatch] = useReducer(
    transitionTodoListView,
    canWrite,
    initialTodoListViewState,
  );
  useEffect(() => {
    dispatch({ canWrite, type: "write-access-changed" });
  }, [canWrite]);
  const { completedCount, itemsById } = model;
  useEffect(() => {
    dispatch({
      completedCount,
      itemIds: new Set(itemsById.keys()),
      type: "items-changed",
    });
  }, [completedCount, itemsById]);
  return [view, dispatch] as const;
}
