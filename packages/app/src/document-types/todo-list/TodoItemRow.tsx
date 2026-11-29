import { ArrowDownIcon } from "@phosphor-icons/react/dist/csr/ArrowDown";
import { ArrowUpIcon } from "@phosphor-icons/react/dist/csr/ArrowUp";
import { type KeyboardEvent, type ReactNode, useId } from "react";
import {
  MiniAppButton,
  MiniAppCheckbox,
} from "../../components/mini-app/MiniAppLayout";
import { classNames } from "../../components/shared/classNames";
import {
  type TodoItemLabels,
  todoItemChips,
  todoItemCompletion,
} from "./todoItemPresentation";
import type { TodoItem } from "./todoItems";
import { todoDueStatus } from "./todoRecurrence";

/** What every row needs from the list, shared rather than threaded per prop. */
export interface TodoRowContext extends TodoItemLabels {
  readonly canWrite: boolean;
  readonly editingItemId: string | null;
  readonly manualOrder: boolean;
  readonly onMove: (id: string, direction: -1 | 1) => void;
  readonly onOpen: (id: string) => void;
  readonly onToggle: (id: string) => void;
  readonly renderEditor: (item: TodoItem, editorId: string) => ReactNode;
}

function TodoItemMeta(params: {
  context: TodoRowContext;
  item: TodoItem;
  subtasks: ReadonlyArray<TodoItem>;
}) {
  const { context, item, subtasks } = params;
  const chips = todoItemChips(item, subtasks, context);
  const completion = todoItemCompletion(item, context);
  const notes = item.notes.trim();

  return (
    <>
      {chips.length > 0 || completion ? (
        <div className="todo-item-meta">
          {chips.map((chip) => (
            <span
              key={chip.key}
              className={classNames("todo-chip", chip.className)}
            >
              {chip.text}
            </span>
          ))}
          {completion ? (
            <span className="todo-item-completion">{completion}</span>
          ) : null}
        </div>
      ) : null}
      {notes.length > 0 ? (
        <p className="todo-item-notes" title={notes}>
          {notes}
        </p>
      ) : null}
    </>
  );
}

function TodoItemMoveButtons(params: {
  canMoveDown: boolean;
  canMoveUp: boolean;
  onMove: (direction: -1 | 1) => void;
  text: string;
}) {
  const { canMoveDown, canMoveUp, onMove, text } = params;
  return (
    <div className="todo-item-move">
      <MiniAppButton
        aria-label={`Move ${text} up`}
        disabled={!canMoveUp}
        onClick={() => onMove(-1)}
        type="button"
        variant="ghost"
      >
        <ArrowUpIcon aria-hidden size={14} />
      </MiniAppButton>
      <MiniAppButton
        aria-label={`Move ${text} down`}
        disabled={!canMoveDown}
        onClick={() => onMove(1)}
        type="button"
        variant="ghost"
      >
        <ArrowDownIcon aria-hidden size={14} />
      </MiniAppButton>
    </div>
  );
}

// Alt+ArrowUp / Alt+ArrowDown on an item's text moves it, the keyboard
// equivalent of its move buttons.
function moveDirectionForKey(
  event: KeyboardEvent<HTMLButtonElement>,
  canMoveUp: boolean,
  canMoveDown: boolean,
): -1 | 1 | null {
  if (!event.altKey) return null;
  if (event.key === "ArrowUp" && canMoveUp) return -1;
  if (event.key === "ArrowDown" && canMoveDown) return 1;
  return null;
}

/** One item, and for a top-level item its subtasks beneath it. */
export function TodoItemRow(params: {
  canMoveDown: boolean;
  canMoveUp: boolean;
  context: TodoRowContext;
  item: TodoItem;
  /** False for a completed top-level item: Done is ordered by completion. */
  movable: boolean;
  subtasks: ReadonlyArray<TodoItem>;
}) {
  const { canMoveDown, canMoveUp, context, item, subtasks } = params;
  const text = item.text.trim().length > 0 ? item.text : "Untitled item";
  const editing = context.editingItemId === item.id;
  const canMove = context.canWrite && context.manualOrder && params.movable;
  const editorId = useId();
  const overdue =
    !item.completed && todoDueStatus(item.dueDate, context.today) === "overdue";
  const move = (direction: -1 | 1) => context.onMove(item.id, direction);

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    const direction = canMove
      ? moveDirectionForKey(event, canMoveUp, canMoveDown)
      : null;
    if (direction !== null) {
      event.preventDefault();
      move(direction);
    }
  };

  return (
    <li
      className={classNames(
        "todo-item",
        item.completed && "todo-item--completed",
        overdue && "todo-item--overdue",
        editing && "todo-item--editing",
      )}
      data-item-id={item.id}
    >
      <div className="todo-item-line">
        <MiniAppCheckbox
          aria-label={`Complete ${text}`}
          checked={item.completed}
          disabled={!context.canWrite}
          onChange={() => context.onToggle(item.id)}
        />
        <div className="todo-item-body">
          <button
            aria-controls={editing ? editorId : undefined}
            aria-expanded={editing}
            className="todo-item-text"
            disabled={!context.canWrite}
            onClick={() => context.onOpen(item.id)}
            onKeyDown={handleKeyDown}
            title={canMove ? "Alt+Arrow keys move the item" : undefined}
            type="button"
          >
            {text}
          </button>
          <TodoItemMeta context={context} item={item} subtasks={subtasks} />
        </div>
        {canMove ? (
          <TodoItemMoveButtons
            canMoveDown={canMoveDown}
            canMoveUp={canMoveUp}
            onMove={move}
            text={text}
          />
        ) : null}
      </div>
      {editing ? context.renderEditor(item, editorId) : null}
      {subtasks.length > 0 ? (
        <ul aria-label={`Subtasks of ${text}`} className="todo-subtasks">
          {subtasks.map((subtask, index) => (
            <TodoItemRow
              key={subtask.id}
              canMoveDown={index < subtasks.length - 1}
              canMoveUp={index > 0}
              context={context}
              item={subtask}
              movable
              subtasks={[]}
            />
          ))}
        </ul>
      ) : null}
    </li>
  );
}
