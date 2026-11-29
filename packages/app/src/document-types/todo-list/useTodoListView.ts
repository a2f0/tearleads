import { useEffect, useReducer } from "react";
import {
  initialTodoListViewState,
  transitionTodoListView,
} from "./todoListViewMachine";

/**
 * The view machine, fed write access first (so a render that grants access
 * and opens an item resolves to editing) and then the current item ids, so an
 * item another peer deleted closes the editor or confirmation pointing at it.
 */
export function useTodoListView(
  canWrite: boolean,
  itemsById: ReadonlyMap<string, unknown>,
) {
  const [view, dispatch] = useReducer(
    transitionTodoListView,
    canWrite,
    initialTodoListViewState,
  );
  useEffect(() => {
    dispatch({ canWrite, type: "write-access-changed" });
  }, [canWrite]);
  useEffect(() => {
    dispatch({ itemIds: new Set(itemsById.keys()), type: "items-changed" });
  }, [itemsById]);
  return [view, dispatch] as const;
}
