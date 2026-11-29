import { createDocumentTypeApp } from "../shared/createDocumentTypeApp";
import { StructuredDocument } from "../shared/StructuredDocument";
import type { TodoRowContext } from "./TodoItemRow";
import {
  TodoItemEditorPanel,
  TodoListDialogs,
  TodoListHeaderFields,
  TodoListProgress,
  TodoListSections,
  TodoListToolbar,
} from "./TodoListParts";
import { TodoQuickAdd } from "./TodoQuickAdd";
import { TODO_LIST_DOCUMENT_KIND } from "./todoListDocumentDefinition";
import {
  type TodoListController,
  useTodoListController,
} from "./useTodoListController";
import "./TodoList.css";

function emptyLabel(controller: TodoListController): string {
  if (controller.todo.model.totalCount === 0) return "No items yet";
  return controller.mineOnly
    ? "Nothing open is assigned to you"
    : "Everything is done";
}

/**
 * A to-do list. Items are checked off, added, opened, and moved in place,
 * without entering edit mode; the toolbar's edit toggle edits the list's own
 * name and description.
 */
function TodoList(params: { initialEditing?: boolean | undefined }) {
  const controller = useTodoListController(params);
  const { todo } = controller;
  const { model } = todo;
  const context: TodoRowContext = {
    ...controller.context,
    renderEditor: (item, editorId) => (
      <TodoItemEditorPanel
        controller={controller}
        editorId={editorId}
        item={item}
      />
    ),
  };

  return (
    <div className="todo-list">
      <TodoListHeaderFields
        disabled={!todo.ready || !todo.canWrite}
        fields={controller.fields}
        isEditing={controller.isEditing}
        onChange={todo.setListFields}
      />
      <TodoListProgress
        completed={model.completedCount}
        total={model.totalCount}
      />
      <TodoListToolbar
        canClear={todo.canWrite && model.completedCount > 0}
        mineAvailable={todo.currentAuthorId !== null}
        mineOnly={controller.mineOnly}
        onClear={() =>
          controller.dispatch({
            count: model.completedCount,
            type: "clear-requested",
          })
        }
        onMineOnly={controller.setMineOnly}
        onSortMode={controller.setSortMode}
        sortMode={controller.sortMode}
      />
      {todo.canWrite ? (
        <TodoQuickAdd
          disabled={!todo.ready}
          label="New item"
          submitLabel="Add item"
          onAdd={controller.addItem}
          placeholder="Add an item"
        />
      ) : null}
      <TodoListSections
        context={context}
        doneNodes={controller.doneNodes}
        emptyLabel={emptyLabel(controller)}
        openNodes={controller.openNodes}
      />
      <TodoListDialogs
        model={model}
        onCancel={controller.settle}
        onConfirmClear={controller.confirmClear}
        onConfirmDelete={controller.confirmDelete}
        view={controller.view}
      />
    </div>
  );
}

function TodoListDocument(params: {
  containerId: string | null;
  initialEditing?: boolean | undefined;
  localId: string;
}) {
  return (
    <StructuredDocument
      fields={<TodoList initialEditing={params.initialEditing} />}
    />
  );
}

export const TodoListDocumentApp = createDocumentTypeApp(
  TODO_LIST_DOCUMENT_KIND,
  TodoListDocument,
);
