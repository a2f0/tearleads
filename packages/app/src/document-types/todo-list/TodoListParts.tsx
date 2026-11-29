import { BroomIcon } from "@phosphor-icons/react/dist/csr/Broom";
import { useId } from "react";
import {
  MiniAppButton,
  MiniAppCheckbox,
  MiniAppProgressBar,
  MiniAppSelect,
} from "../../components/mini-app/MiniAppLayout";
import {
  StructuredDocumentField,
  StructuredDocumentFields,
  StructuredDocumentReadFields,
} from "../shared/StructuredDocument";
import { TodoConfirmDialog } from "./TodoConfirmDialog";
import { TodoItemEditor } from "./TodoItemEditor";
import { TodoItemRow, type TodoRowContext } from "./TodoItemRow";
import {
  planClearCompleted,
  planRemoveItem,
  planSetParent,
  todoParentCandidates,
} from "./todoItemActions";
import type {
  TodoItem,
  TodoListModel,
  TodoNode,
  TodoSortMode,
} from "./todoItems";
import {
  TODO_LIST_FIELDS,
  type TodoListDocumentFields,
} from "./todoListDocumentDefinition";
import type { TodoListViewState } from "./todoListViewMachine";
import type { TodoListController } from "./useTodoListController";

const SORT_OPTIONS: ReadonlyArray<{ label: string; value: TodoSortMode }> = [
  { label: "Manual order", value: "manual" },
  { label: "Due date", value: "due" },
  { label: "Priority", value: "priority" },
];

function isSortMode(value: string): value is TodoSortMode {
  return SORT_OPTIONS.some((option) => option.value === value);
}

/** The list's name and description, read or edited. */
export function TodoListHeaderFields(params: {
  disabled: boolean;
  fields: TodoListDocumentFields;
  isEditing: boolean;
  onChange: (patch: Partial<TodoListDocumentFields>) => void;
}) {
  const { disabled, fields, isEditing, onChange } = params;
  const id = useId();
  if (!isEditing) {
    return fields.description.trim().length > 0 ? (
      <StructuredDocumentReadFields
        fields={[{ label: "Description", value: fields.description }]}
      />
    ) : null;
  }
  return (
    <StructuredDocumentFields>
      {TODO_LIST_FIELDS.map((field) => (
        <StructuredDocumentField
          key={field.key}
          inputId={`${id}-${field.key}`}
          label={field.label}
        >
          <input
            id={`${id}-${field.key}`}
            autoComplete="off"
            disabled={disabled}
            onChange={(event) => onChange({ [field.key]: event.target.value })}
            placeholder={"placeholder" in field ? field.placeholder : undefined}
            value={fields[field.key]}
          />
        </StructuredDocumentField>
      ))}
    </StructuredDocumentFields>
  );
}

export function TodoListProgress(params: { completed: number; total: number }) {
  const { completed, total } = params;
  if (total === 0) return null;
  const label = `${completed} of ${total} done`;
  return (
    <div className="todo-progress">
      <MiniAppProgressBar label={label} percent={(completed / total) * 100} />
      <span>{label}</span>
    </div>
  );
}

export function TodoListToolbar(params: {
  canClear: boolean;
  mineAvailable: boolean;
  mineOnly: boolean;
  onClear: () => void;
  onMineOnly: (mineOnly: boolean) => void;
  onSortMode: (sortMode: TodoSortMode) => void;
  sortMode: TodoSortMode;
}) {
  const sortId = useId();
  const mineId = useId();
  return (
    <div className="todo-toolbar">
      <div className="todo-toolbar-field">
        <label htmlFor={sortId}>Sort</label>
        <MiniAppSelect
          id={sortId}
          onChange={(event) => {
            const { value } = event.target;
            if (isSortMode(value)) params.onSortMode(value);
          }}
          value={params.sortMode}
        >
          {SORT_OPTIONS.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </MiniAppSelect>
      </div>
      <div className="todo-toolbar-field">
        <MiniAppCheckbox
          id={mineId}
          checked={params.mineOnly}
          disabled={!params.mineAvailable}
          onChange={(event) => params.onMineOnly(event.target.checked)}
        />
        <label htmlFor={mineId}>Assigned to me</label>
      </div>
      {params.canClear ? (
        <MiniAppButton
          onClick={params.onClear}
          type="button"
          variant="ghost"
          withIcon
        >
          <BroomIcon aria-hidden size={16} />
          Clear Completed
        </MiniAppButton>
      ) : null}
    </div>
  );
}

function TodoNodeList(params: {
  context: TodoRowContext;
  label: string;
  nodes: ReadonlyArray<TodoNode>;
}) {
  const { context, label, nodes } = params;
  return (
    <ul aria-label={label} className="todo-items">
      {nodes.map((node, index) => (
        <TodoItemRow
          key={node.item.id}
          canMoveDown={index < nodes.length - 1}
          canMoveUp={index > 0}
          context={context}
          item={node.item}
          movable={!node.item.completed}
          subtasks={node.subtasks}
        />
      ))}
    </ul>
  );
}

/** The open items, then the completed ones folded under "Done". */
export function TodoListSections(params: {
  context: TodoRowContext;
  doneNodes: ReadonlyArray<TodoNode>;
  emptyLabel: string;
  openNodes: ReadonlyArray<TodoNode>;
}) {
  const { context, doneNodes, openNodes } = params;
  return (
    <>
      {openNodes.length > 0 ? (
        <TodoNodeList context={context} label="Open items" nodes={openNodes} />
      ) : (
        <p className="todo-empty">{params.emptyLabel}</p>
      )}
      {doneNodes.length > 0 ? (
        <details className="todo-done">
          <summary>Done ({doneNodes.length})</summary>
          <TodoNodeList
            context={context}
            label="Done items"
            nodes={doneNodes}
          />
        </details>
      ) : null}
    </>
  );
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

export function TodoListDialogs(params: {
  model: TodoListModel;
  onCancel: () => void;
  onConfirmClear: () => void;
  onConfirmDelete: (itemId: string) => void;
  view: TodoListViewState;
}) {
  const { model, onCancel, view } = params;
  if (view.status === "confirming-delete") {
    // Counted from the live list: exactly what confirming removes.
    const subtaskCount = Math.max(
      0,
      planRemoveItem(model, view.itemId).length - 1,
    );
    return (
      <TodoConfirmDialog
        confirmLabel="Delete"
        message={
          subtaskCount > 0
            ? `This deletes the item and its ${plural(subtaskCount, "subtask", "subtasks")}.`
            : "This deletes the item."
        }
        onCancel={onCancel}
        onConfirm={() => params.onConfirmDelete(view.itemId)}
        title="Delete item?"
      />
    );
  }
  if (view.status === "confirming-clear") {
    return (
      <TodoConfirmDialog
        confirmLabel="Clear"
        message={`This deletes ${plural(planClearCompleted(model).length, "completed item", "completed items")}. Open subtasks of a completed item are kept.`}
        onCancel={onCancel}
        onConfirm={params.onConfirmClear}
        title="Clear completed items?"
      />
    );
  }
  return null;
}

/** The editor for one item, wired to the list's planned writes. */
export function TodoItemEditorPanel(params: {
  controller: TodoListController;
  editorId: string;
  item: TodoItem;
}) {
  const { controller, item } = params;
  const { addItem, applyWrites, model, updateItem } = controller.todo;
  const rootId = model.rootIdOf(item.id);
  return (
    <TodoItemEditor
      assignees={controller.assignees}
      editorId={params.editorId}
      isSubtask={rootId !== null}
      item={item}
      onAddSubtask={(text) => addItem({ parentId: item.id, text })}
      onChange={(patch) => updateItem(item.id, patch)}
      onClose={() => controller.dispatch({ type: "edit-closed" })}
      onDelete={() =>
        controller.dispatch({ itemId: item.id, type: "delete-requested" })
      }
      onSetParent={(parentId) =>
        applyWrites(planSetParent(model, item.id, parentId))
      }
      parentCandidates={todoParentCandidates(model, item.id)}
      parentId={rootId ?? ""}
    />
  );
}
