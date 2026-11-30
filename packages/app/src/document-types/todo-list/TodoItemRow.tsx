import {
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useId,
  useRef,
} from "react";
import {
  ArrowDownIcon,
  ArrowsClockwiseIcon,
  ArrowUpIcon,
  CalendarIcon,
  CaretDownIcon,
  ListChecksIcon,
  UserIcon,
  WarningCircleIcon,
} from "../../components/icons/themedIcons";
import {
  MiniAppButton,
  MiniAppCheckbox,
} from "../../components/mini-app/MiniAppLayout";
import { classNames } from "../../components/shared/classNames";
import {
  type TodoChipKind,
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
  readonly onCloseEditor: () => void;
  readonly onMove: (id: string, direction: -1 | 1) => void;
  readonly onOpen: (id: string) => void;
  readonly onToggle: (id: string) => void;
  readonly renderEditor: (
    item: TodoItem,
    editorId: string,
    onClose: () => void,
  ) => ReactNode;
}

function ChipIcon(params: { kind: TodoChipKind }) {
  switch (params.kind) {
    case "overdue":
      return <WarningCircleIcon aria-hidden size={12} />;
    case "due":
      return <CalendarIcon aria-hidden size={12} />;
    case "repeat":
      return <ArrowsClockwiseIcon aria-hidden size={12} />;
    case "assignee":
      return <UserIcon aria-hidden size={12} />;
    case "subtasks":
      return <ListChecksIcon aria-hidden size={12} />;
    case "priority":
      return null;
    default: {
      const unreachable: never = params.kind;
      throw new Error(`Unknown chip kind ${String(unreachable)}`);
    }
  }
}

function hasTodoItemDetails(
  item: TodoItem,
  subtasks: ReadonlyArray<TodoItem>,
  context: TodoRowContext,
): boolean {
  return (
    todoItemChips(item, subtasks, context).length > 0 ||
    todoItemCompletion(item, context) !== null ||
    item.notes.trim().length > 0
  );
}

function TodoItemMeta(params: {
  context: TodoRowContext;
  id: string;
  item: TodoItem;
  subtasks: ReadonlyArray<TodoItem>;
}) {
  const { context, id, item, subtasks } = params;
  const chips = todoItemChips(item, subtasks, context);
  const completion = todoItemCompletion(item, context);
  const notes = item.notes.trim();
  if (chips.length === 0 && !completion && notes.length === 0) return null;

  return (
    <div className="todo-item-details" id={id}>
      {chips.length > 0 || completion ? (
        <div className="todo-item-meta">
          {chips.map((chip) => (
            <span
              key={chip.key}
              className={classNames("todo-chip", chip.className)}
            >
              <ChipIcon kind={chip.kind} />
              {chip.text}
            </span>
          ))}
          {completion ? (
            <span className="todo-item-completion">{completion}</span>
          ) : null}
        </div>
      ) : null}
      {notes.length > 0 ? (
        <p
          className="todo-item-notes"
          title={context.canWrite ? notes : undefined}
        >
          {notes}
        </p>
      ) : null}
    </div>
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
        className="mini-app-icon-button todo-item-move-button"
        disabled={!canMoveUp}
        onClick={() => onMove(-1)}
        title={`Move ${text} up (Alt+Up)`}
        type="button"
        variant="ghost"
      >
        <ArrowUpIcon aria-hidden size={14} />
      </MiniAppButton>
      <MiniAppButton
        aria-label={`Move ${text} down`}
        className="mini-app-icon-button todo-item-move-button"
        disabled={!canMoveDown}
        onClick={() => onMove(1)}
        title={`Move ${text} down (Alt+Down)`}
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

function TodoItemTitleControl(params: {
  canMove: boolean;
  canMoveDown: boolean;
  canMoveUp: boolean;
  canWrite: boolean;
  describedby: string | undefined;
  editing: boolean;
  editorId: string;
  onMove: (direction: -1 | 1) => void;
  onOpen: () => void;
  showMoveHint: boolean;
  text: string;
  triggerRef: RefObject<HTMLButtonElement | null>;
}) {
  if (!params.canWrite) {
    return (
      <span className="todo-item-title todo-item-title--readonly">
        {params.text}
      </span>
    );
  }
  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    const direction = params.canMove
      ? moveDirectionForKey(event, params.canMoveUp, params.canMoveDown)
      : null;
    if (direction !== null) {
      event.preventDefault();
      params.onMove(direction);
      requestAnimationFrame(() => params.triggerRef.current?.focus());
    }
  };
  return (
    <button
      ref={params.triggerRef}
      aria-controls={params.editing ? params.editorId : undefined}
      aria-describedby={params.describedby}
      aria-expanded={params.editing}
      className="todo-item-text"
      onClick={params.onOpen}
      onKeyDown={handleKeyDown}
      title={
        params.showMoveHint
          ? "Click to edit · Alt+Arrow keys reorder"
          : undefined
      }
      type="button"
    >
      <span className="todo-item-title">{params.text}</span>
      <CaretDownIcon
        aria-hidden
        className={classNames(
          "todo-item-chevron",
          params.editing && "todo-item-chevron--open",
        )}
        size={14}
      />
    </button>
  );
}

function todoItemRowClassName(params: {
  canWrite: boolean;
  editing: boolean;
  isSubtask: boolean | undefined;
  item: TodoItem;
  today: string;
}): string | undefined {
  const { item } = params;
  const overdue =
    !item.completed && todoDueStatus(item.dueDate, params.today) === "overdue";
  const highPriority = !item.completed && !overdue && item.priority === "high";
  return classNames(
    "todo-item",
    params.isSubtask && "todo-item--subtask",
    !params.canWrite && "todo-item--readonly",
    item.completed && "todo-item--completed",
    overdue && "todo-item--overdue",
    highPriority && "todo-item--priority-high",
    params.editing && "todo-item--editing",
  );
}

/** One item, and for a top-level item its subtasks beneath it. */
export function TodoItemRow(params: {
  canMoveDown: boolean;
  canMoveUp: boolean;
  context: TodoRowContext;
  isSubtask?: boolean | undefined;
  item: TodoItem;
  /** False for a completed top-level item: Done is ordered by completion. */
  movable: boolean;
  subtasks: ReadonlyArray<TodoItem>;
}) {
  const { canMoveDown, canMoveUp, context, item, subtasks } = params;
  const text = item.text.trim().length > 0 ? item.text : "Untitled item";
  const editing = context.editingItemId === item.id;
  const canMove = context.canWrite && context.manualOrder && params.movable;
  const showMove = canMove && (canMoveUp || canMoveDown);
  const checkId = useId();
  const editorId = useId();
  const metaId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const hasMeta = hasTodoItemDetails(item, subtasks, context);
  const move = (direction: -1 | 1) => context.onMove(item.id, direction);
  const handleCloseEditor = () => {
    context.onCloseEditor();
    requestAnimationFrame(() => triggerRef.current?.focus());
  };

  return (
    <li
      className={todoItemRowClassName({
        canWrite: context.canWrite,
        editing,
        isSubtask: params.isSubtask,
        item,
        today: context.today,
      })}
      data-item-id={item.id}
    >
      <div className="todo-item-line">
        <label className="todo-item-check" htmlFor={checkId}>
          <MiniAppCheckbox
            aria-label={`Complete ${text}`}
            checked={item.completed}
            disabled={!context.canWrite}
            id={checkId}
            onChange={() => context.onToggle(item.id)}
          />
        </label>
        <div className="todo-item-body">
          <TodoItemTitleControl
            canMove={canMove}
            canMoveDown={canMoveDown}
            canMoveUp={canMoveUp}
            canWrite={context.canWrite}
            describedby={hasMeta ? metaId : undefined}
            editing={editing}
            editorId={editorId}
            onMove={move}
            onOpen={() => context.onOpen(item.id)}
            showMoveHint={showMove}
            text={text}
            triggerRef={triggerRef}
          />
          <TodoItemMeta
            context={context}
            id={metaId}
            item={item}
            subtasks={subtasks}
          />
        </div>
        {showMove ? (
          <TodoItemMoveButtons
            canMoveDown={canMoveDown}
            canMoveUp={canMoveUp}
            onMove={move}
            text={text}
          />
        ) : null}
      </div>
      {editing ? context.renderEditor(item, editorId, handleCloseEditor) : null}
      {subtasks.length > 0 ? (
        <ul aria-label={`Subtasks of ${text}`} className="todo-subtasks">
          {subtasks.map((subtask, index) => (
            <TodoItemRow
              key={subtask.id}
              canMoveDown={index < subtasks.length - 1}
              canMoveUp={index > 0}
              context={context}
              isSubtask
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
