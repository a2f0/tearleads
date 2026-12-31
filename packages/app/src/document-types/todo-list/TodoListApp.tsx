import { TODO_LIST_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/todo-list/todoListDocumentDefinition";
import { createDocumentTypeApp } from "../shared/createDocumentTypeApp";
import { StructuredDocument } from "../shared/structured/StructuredDocument";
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
import { useTodoListController } from "./useTodoListController";
import "./TodoList.css";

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
    renderEditor: (item, editorId, onClose) => (
      <TodoItemEditorPanel
        controller={controller}
        editorId={editorId}
        item={item}
        onClose={onClose}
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
        overdue={controller.overdueCount}
        total={model.totalCount}
      />
      {todo.canWrite ? (
        <TodoQuickAdd
          disabled={!todo.ready}
          label="New item"
          submitLabel="Add item"
          onAdd={controller.addItem}
          placeholder="Add an item…"
        />
      ) : null}
      {model.totalCount > 0 ? (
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
      ) : null}
      <TodoListSections
        context={context}
        doneExpanded={controller.doneExpanded}
        doneNodes={controller.doneNodes}
        mineOnly={controller.mineOnly}
        onShowAll={() => controller.setMineOnly(false)}
        onToggleDone={controller.setDoneExpanded}
        openNodes={controller.openNodes}
        totalCount={model.totalCount}
      />
      <TodoListDialogs
        model={model}
        onCancel={controller.cancelConfirmation}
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
