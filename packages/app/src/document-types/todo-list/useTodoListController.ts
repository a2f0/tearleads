import { readTodoListFieldValues } from "@tearleads/app-domain/document-types/todo-list/todoListDocumentDefinition";
import { localDateOnly } from "@tearleads/app-domain/document-types/todo-list/todoRecurrence";
import { useMemo, useState } from "react";
import {
  useStructuredDocumentEditAction,
  useStructuredDocumentEditing,
} from "../shared/structured/StructuredDocument";
import type { TodoRowContext } from "./TodoItemRow";
import {
  planClearCompleted,
  planMoveItem,
  planRemoveItem,
  planToggleCompletion,
  type TodoRowWrite,
} from "./todoItemActions";
import { countOverdueTodoItems } from "./todoItemPresentation";
import {
  isTodoNodeAssignedTo,
  type TodoNode,
  type TodoSortMode,
} from "./todoItems";
import { activeTodoEditingItemId } from "./todoListViewMachine";
import { useTodoAssigneeRoster } from "./useTodoAssigneeRoster";
import { useTodoListDocument } from "./useTodoListDocument";
import { useTodoListView } from "./useTodoListView";

function useListEditing(
  canWrite: boolean,
  ready: boolean,
  initialEditing: boolean | undefined,
): boolean {
  const [isEditing, , toggleEditing] = useStructuredDocumentEditing(
    canWrite,
    initialEditing,
  );
  useStructuredDocumentEditAction({
    disabled: !ready || !canWrite,
    id: "todo-list-toggle-edit",
    isEditing,
    onToggleEditing: toggleEditing,
  });
  return isEditing;
}

function filterMine(
  nodes: ReadonlyArray<TodoNode>,
  mineOnly: boolean,
  userId: string | null,
): ReadonlyArray<TodoNode> {
  return mineOnly && userId
    ? nodes.filter((node) => isTodoNodeAssignedTo(node, userId))
    : nodes;
}

function removedIdsOf(writes: ReadonlyArray<TodoRowWrite>): Set<string> {
  return new Set(
    writes.filter((write) => write.type === "remove").map((write) => write.id),
  );
}

/**
 * Everything the to-do list view does, apart from how it looks: the document
 * and its planned writes, the roster, the view machine, and the viewer's own
 * sort, "assigned to me", and Done disclosure choices (local to this view, not
 * the document).
 */
export function useTodoListController(input: {
  initialEditing?: boolean | undefined;
}) {
  const [sortMode, setSortMode] = useState<TodoSortMode>("manual");
  const [mineChosen, setMineOnly] = useState(false);
  const [doneExpanded, setDoneExpanded] = useState(true);
  const todo = useTodoListDocument(sortMode);
  const { applyWrites, canWrite, currentAuthorId, model } = todo;
  // "Assigned to me" needs a "me": signed out, the filter is off.
  const mineOnly = mineChosen && currentAuthorId !== null;
  const assignees = useTodoAssigneeRoster(currentAuthorId);
  const isEditing = useListEditing(canWrite, todo.ready, input.initialEditing);
  const [view, dispatch] = useTodoListView(canWrite, model);
  const fields = useMemo(
    () => readTodoListFieldValues(todo.structuredFields),
    [todo.structuredFields],
  );
  const today = localDateOnly(new Date());
  const overdueCount = useMemo(
    () => countOverdueTodoItems(model.itemsById.values(), today),
    [model.itemsById, today],
  );
  const editingItemId = activeTodoEditingItemId(view);

  const context: Omit<TodoRowContext, "renderEditor"> = {
    canWrite,
    editingItemId,
    labelFor: assignees.labelFor,
    manualOrder: sortMode === "manual" && !mineOnly,
    onCloseEditor: () => dispatch({ type: "edit-closed" }),
    onMove: (id, direction) => applyWrites(planMoveItem(model, id, direction)),
    onOpen: (id) =>
      dispatch(
        view.status === "editing" && view.itemId === id
          ? { type: "edit-closed" }
          : { itemId: id, type: "edit-opened" },
      ),
    onToggle: (id) => applyWrites(planToggleCompletion(model, id, new Date())),
    resolveRowWriter: todo.resolveRowWriter,
    today,
  };

  return {
    addItem: (text: string) => {
      const assignee = mineOnly && currentAuthorId ? currentAuthorId : "";
      return todo.addItem({
        fields: assignee ? { assignee } : undefined,
        text,
      });
    },
    assignees,
    cancelConfirmation: () => dispatch({ type: "confirmation-cancelled" }),
    confirmClear: () => {
      const writes = planClearCompleted(model);
      applyWrites(writes);
      dispatch({
        removedIds: removedIdsOf(writes),
        type: "confirmation-confirmed",
      });
    },
    confirmDelete: (itemId: string) => {
      const writes = planRemoveItem(model, itemId);
      applyWrites(writes);
      dispatch({
        removedIds: removedIdsOf(writes),
        type: "confirmation-confirmed",
      });
    },
    context,
    dispatch,
    doneExpanded,
    doneNodes: filterMine(model.done, mineOnly, currentAuthorId),
    fields,
    isEditing,
    mineOnly,
    openNodes: filterMine(model.open, mineOnly, currentAuthorId),
    overdueCount,
    setDoneExpanded,
    setMineOnly,
    setSortMode,
    sortMode,
    todo,
    view,
  };
}

export type TodoListController = ReturnType<typeof useTodoListController>;
