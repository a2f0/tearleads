import {
  TODO_LIST_FIELDS,
  type TodoListDocumentFields,
} from "@tearleads/app-domain/document-types/todo-list/todoListDocumentDefinition";
import { useId } from "react";
import {
  BroomIcon,
  CaretDownIcon,
  CheckCircleIcon,
  ListChecksIcon,
} from "../../components/icons/themedIcons";
import { MiniAppSelectMenu } from "../../components/mini-app/controls/MiniAppSelectMenu";
import type { MiniAppSelectMenuOption } from "../../components/mini-app/controls/MiniAppSelectMenuState";
import {
  MiniAppButton,
  MiniAppCheckbox,
  MiniAppConfirmDialog,
  MiniAppModalHighlight,
  MiniAppProgressBar,
} from "../../components/mini-app/MiniAppLayout";
import { classNames } from "../../components/shared/classNames";
import {
  StructuredDocumentField,
  StructuredDocumentFields,
} from "../shared/structured/StructuredDocument";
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
import type { TodoListViewState } from "./todoListViewMachine";
import type { TodoListController } from "./useTodoListController";

const SORT_OPTIONS: ReadonlyArray<{ label: string; value: TodoSortMode }> = [
  { label: "Manual order", value: "manual" },
  { label: "Due date", value: "due" },
  { label: "Priority", value: "priority" },
];

const SORT_MENU_OPTIONS: ReadonlyArray<MiniAppSelectMenuOption> =
  SORT_OPTIONS.map((option) => ({ id: option.value, label: option.label }));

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
    const description = fields.description.trim();
    return description.length > 0 ? (
      <p className="todo-list-description">{description}</p>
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
            placeholder={field.placeholder}
            value={fields[field.key]}
          />
        </StructuredDocumentField>
      ))}
    </StructuredDocumentFields>
  );
}

export function TodoListProgress(params: {
  completed: number;
  overdue: number;
  total: number;
}) {
  const { completed, overdue, total } = params;
  if (total === 0) return null;
  const label =
    completed === total ? `All ${total} done` : `${completed} of ${total} done`;
  return (
    <div className="todo-progress">
      <MiniAppProgressBar label={label} percent={(completed / total) * 100} />
      <div className="todo-progress-meta">
        <span>{label}</span>
        {overdue > 0 ? (
          <span className="todo-progress-overdue">{overdue} overdue</span>
        ) : null}
      </div>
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
        <label className="todo-toolbar-label" htmlFor={sortId}>
          Sort
        </label>
        <MiniAppSelectMenu
          ariaLabel="Sort"
          className="todo-sort-select"
          id={sortId}
          onChange={(value) => {
            if (isSortMode(value)) params.onSortMode(value);
          }}
          options={SORT_MENU_OPTIONS}
          portaled
          value={params.sortMode}
        />
      </div>
      {params.mineAvailable ? (
        <label
          className="mini-app-checkbox-label todo-mine-toggle"
          htmlFor={mineId}
        >
          <MiniAppCheckbox
            id={mineId}
            checked={params.mineOnly}
            onChange={(event) => params.onMineOnly(event.target.checked)}
          />
          <span>Assigned to me</span>
        </label>
      ) : null}
      {params.canClear ? (
        <MiniAppButton
          className="todo-toolbar-clear"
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

function TodoEmptyOpenState(params: {
  canWrite: boolean;
  mineOnly: boolean;
  onShowAll: () => void;
  totalCount: number;
}) {
  if (params.totalCount === 0) {
    return (
      <div className="todo-empty-card">
        <ListChecksIcon aria-hidden className="todo-empty-icon" size={24} />
        <div className="todo-empty-copy">
          <strong>No items yet</strong>
          <span>
            {params.canWrite
              ? "Add an item above to start your list."
              : "This to-do list has no items."}
          </span>
        </div>
      </div>
    );
  }
  if (params.mineOnly) {
    return (
      <div className="todo-empty-card todo-empty-card--inline">
        <span className="todo-empty-text">Nothing open is assigned to you</span>
        <MiniAppButton onClick={params.onShowAll} type="button" variant="ghost">
          Show all items
        </MiniAppButton>
      </div>
    );
  }
  return (
    <div className="todo-empty-card todo-empty-card--inline">
      <CheckCircleIcon aria-hidden className="todo-empty-icon" size={18} />
      <span className="todo-empty-text">Everything is done</span>
    </div>
  );
}

/** The open items, then the completed ones under a collapsible "Done" header. */
export function TodoListSections(params: {
  context: TodoRowContext;
  doneExpanded: boolean;
  doneNodes: ReadonlyArray<TodoNode>;
  mineOnly: boolean;
  onShowAll: () => void;
  onToggleDone: (expanded: boolean) => void;
  openNodes: ReadonlyArray<TodoNode>;
  totalCount: number;
}) {
  const { context, doneExpanded, doneNodes, openNodes } = params;
  const donePanelId = useId();
  return (
    <>
      {openNodes.length > 0 ? (
        <TodoNodeList context={context} label="Open items" nodes={openNodes} />
      ) : (
        <TodoEmptyOpenState
          canWrite={context.canWrite}
          mineOnly={params.mineOnly}
          onShowAll={params.onShowAll}
          totalCount={params.totalCount}
        />
      )}
      {doneNodes.length > 0 ? (
        <section aria-label="Completed items" className="todo-done">
          <div className="todo-done-header">
            <button
              aria-controls={doneExpanded ? donePanelId : undefined}
              aria-expanded={doneExpanded}
              className="todo-done-toggle"
              onClick={() => params.onToggleDone(!doneExpanded)}
              type="button"
            >
              <CaretDownIcon
                aria-hidden
                className={classNames(
                  "todo-done-chevron",
                  doneExpanded && "todo-done-chevron--open",
                )}
                size={14}
              />
              <span>Done ({doneNodes.length})</span>
            </button>
          </div>
          {doneExpanded ? (
            <div id={donePanelId}>
              <TodoNodeList
                context={context}
                label="Done items"
                nodes={doneNodes}
              />
            </div>
          ) : null}
        </section>
      ) : null}
    </>
  );
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

// A removal asks first. It is a local CRDT edit with no round-trip, so these
// dialogs have no busy state.
export function TodoListDialogs(params: {
  model: TodoListModel;
  onCancel: () => void;
  onConfirmClear: () => void;
  onConfirmDelete: (itemId: string) => void;
  view: TodoListViewState;
}) {
  const { model, onCancel, view } = params;
  if (view.status === "confirming-delete") {
    const item = model.itemsById.get(view.itemId);
    const title = item?.text.trim() || "Untitled item";
    // Counted from the live list: exactly what confirming removes.
    const subtaskCount = Math.max(
      0,
      planRemoveItem(model, view.itemId).length - 1,
    );
    return (
      <MiniAppConfirmDialog
        cancelLabel="Cancel"
        onCancel={onCancel}
        onSubmit={() => params.onConfirmDelete(view.itemId)}
        submitLabel="Delete"
        submitVariant="danger"
        title="Delete item?"
      >
        This deletes <MiniAppModalHighlight>{title}</MiniAppModalHighlight>
        {subtaskCount > 0
          ? ` and its ${plural(subtaskCount, "subtask", "subtasks")}.`
          : "."}
      </MiniAppConfirmDialog>
    );
  }
  if (view.status === "confirming-clear") {
    const count = planClearCompleted(model).length;
    return (
      <MiniAppConfirmDialog
        cancelLabel="Cancel"
        onCancel={onCancel}
        onSubmit={params.onConfirmClear}
        submitLabel="Clear"
        submitVariant="danger"
        title="Clear completed items?"
      >
        This deletes{" "}
        <MiniAppModalHighlight>
          {plural(count, "completed item", "completed items")}
        </MiniAppModalHighlight>
        . Open subtasks of a completed item are kept.
      </MiniAppConfirmDialog>
    );
  }
  return null;
}

/** The editor for one item, wired to the list's planned writes. */
export function TodoItemEditorPanel(params: {
  controller: TodoListController;
  editorId: string;
  item: TodoItem;
  onClose: () => void;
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
      onClose={params.onClose}
      onDelete={() =>
        controller.dispatch({ itemId: item.id, type: "delete-requested" })
      }
      onSetParent={(parentId) =>
        applyWrites(planSetParent(model, item.id, parentId))
      }
      parentCandidates={todoParentCandidates(model, item.id)}
      parentId={rootId ?? ""}
      today={controller.context.today}
    />
  );
}
