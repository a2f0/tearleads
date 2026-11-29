import { useMemo, useState } from "react";
import {
  useStructuredDocumentEditAction,
  useStructuredDocumentEditing,
} from "../shared/StructuredDocument";
import type { TodoRowContext } from "./TodoItemRow";
import {
  planClearCompleted,
  planMoveItem,
  planRemoveItem,
  planToggleCompletion,
} from "./todoItemActions";
import {
  isTodoNodeAssignedTo,
  type TodoNode,
  type TodoSortMode,
} from "./todoItems";
import { readTodoListFieldValues } from "./todoListDocumentDefinition";
import { localDateOnly } from "./todoRecurrence";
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

/**
 * Everything the to-do list view does, apart from how it looks: the document
 * and its planned writes, the roster, the view machine, and the viewer's own
 * sort and "assigned to me" choices (local to this view, not the document).
 */
export function useTodoListController(input: {
  initialEditing?: boolean | undefined;
}) {
  const [sortMode, setSortMode] = useState<TodoSortMode>("manual");
  const [mineChosen, setMineOnly] = useState(false);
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
  const editingItemId = view.status === "editing" ? view.itemId : null;

  const context: Omit<TodoRowContext, "renderEditor"> = {
    canWrite,
    editingItemId,
    labelFor: assignees.labelFor,
    manualOrder: sortMode === "manual" && !mineOnly,
    onMove: (id, direction) => applyWrites(planMoveItem(model, id, direction)),
    onOpen: (id) =>
      dispatch(
        editingItemId === id
          ? { type: "edit-closed" }
          : { itemId: id, type: "edit-opened" },
      ),
    onToggle: (id) => applyWrites(planToggleCompletion(model, id, new Date())),
    resolveRowWriter: todo.resolveRowWriter,
    today: localDateOnly(new Date()),
  };

  const settle = () => dispatch({ type: "confirmation-settled" });
  return {
    addItem: (text: string) => {
      const assignee = mineOnly && currentAuthorId ? currentAuthorId : "";
      return todo.addItem({
        fields: assignee ? { assignee } : undefined,
        text,
      });
    },
    assignees,
    confirmClear: () => {
      applyWrites(planClearCompleted(model));
      settle();
    },
    confirmDelete: (itemId: string) => {
      applyWrites(planRemoveItem(model, itemId));
      settle();
    },
    context,
    dispatch,
    doneNodes: filterMine(model.done, mineOnly, currentAuthorId),
    fields,
    isEditing,
    mineOnly,
    openNodes: filterMine(model.open, mineOnly, currentAuthorId),
    setMineOnly,
    setSortMode,
    settle,
    sortMode,
    todo,
    view,
  };
}

export type TodoListController = ReturnType<typeof useTodoListController>;
