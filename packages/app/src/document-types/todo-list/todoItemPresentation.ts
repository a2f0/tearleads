import type { RowWriterResolver } from "../../stores/documents/useDocumentRowWriters";
import { TODO_ITEM_FIELDS, todoPriorityLabel } from "./todoItemFields";
import type { TodoItem, TodoNode } from "./todoItems";
import {
  addTodoDays,
  localDateOnly,
  todoDueStatus,
  todoRepeatLabel,
} from "./todoRecurrence";

export type TodoChipKind =
  | "assignee"
  | "due"
  | "overdue"
  | "priority"
  | "repeat"
  | "subtasks";

export interface TodoItemChip {
  readonly className?: string | undefined;
  readonly key: string;
  readonly kind: TodoChipKind;
  readonly text: string;
}

export interface TodoItemLabels {
  readonly labelFor: (userId: string) => string;
  readonly resolveRowWriter: RowWriterResolver;
  readonly today: string;
}

/** "2026-11-28 14:05" in the viewer's time zone, or "" for a bad timestamp. */
function formatLocalTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${localDateOnly(date)} ${hours}:${minutes}`;
}

function dueChip(item: TodoItem, today: string): TodoItemChip | null {
  if (item.completed) return null;
  const status = todoDueStatus(item.dueDate, today);
  switch (status) {
    case "none":
      return null;
    case "overdue":
      return {
        className: "todo-chip--overdue",
        key: "due",
        kind: "overdue",
        text: `Overdue · ${item.dueDate}`,
      };
    case "today":
      return {
        className: "todo-chip--today",
        key: "due",
        kind: "due",
        text: "Due today",
      };
    case "upcoming": {
      const tomorrow = item.dueDate === addTodoDays(today, 1);
      return {
        className: tomorrow ? "todo-chip--tomorrow" : "todo-chip--upcoming",
        key: "due",
        kind: "due",
        text: tomorrow ? "Due tomorrow" : `Due ${item.dueDate}`,
      };
    }
    default: {
      const unreachable: never = status;
      throw new Error(`Unknown due status ${String(unreachable)}`);
    }
  }
}

/** The short facts shown under an item: due, priority, repeat, who, progress. */
export function todoItemChips(
  item: TodoItem,
  subtasks: ReadonlyArray<TodoItem>,
  labels: TodoItemLabels,
): TodoItemChip[] {
  const done = subtasks.filter((subtask) => subtask.completed).length;
  const chips: Array<TodoItemChip | null> = [
    dueChip(item, labels.today),
    item.priority === ""
      ? null
      : {
          className: `todo-chip--priority-${item.priority}`,
          key: "priority",
          kind: "priority",
          text: `${todoPriorityLabel(item.priority)} priority`,
        },
    item.repeat === ""
      ? null
      : {
          key: "repeat",
          kind: "repeat",
          text: `Repeats ${todoRepeatLabel(item.repeat).toLowerCase()}`,
        },
    item.assignee === ""
      ? null
      : {
          key: "assignee",
          kind: "assignee",
          text: `Assigned to ${labels.labelFor(item.assignee)}`,
        },
    subtasks.length === 0
      ? null
      : {
          className:
            done === subtasks.length ? "todo-chip--subtasks-done" : undefined,
          key: "subtasks",
          kind: "subtasks",
          text: `${done}/${subtasks.length} subtasks`,
        },
  ];
  return chips.filter((chip): chip is TodoItemChip => chip !== null);
}

/** Count open items (top-level or subtasks) past their due date. */
export function countOverdueTodoItems(
  items: Iterable<TodoItem>,
  today: string,
): number {
  let count = 0;
  for (const item of items) {
    if (!item.completed && todoDueStatus(item.dueDate, today) === "overdue") {
      count += 1;
    }
  }
  return count;
}

export function countOverdueTodoNodes(
  nodes: ReadonlyArray<TodoNode>,
  today: string,
): number {
  return countOverdueTodoItems(
    nodes.flatMap((node) => [node.item, ...node.subtasks]),
    today,
  );
}

function completionLine(
  verb: string,
  at: string,
  editorPeer: string | null | undefined,
  labels: TodoItemLabels,
): string | null {
  const when = formatLocalTimestamp(at);
  if (when.length === 0) return null;
  // The verified writer of the completion cell, never a stored name.
  const writer = labels.resolveRowWriter(editorPeer ?? null);
  return writer
    ? `${verb} ${when} by ${labels.labelFor(writer)}`
    : `${verb} ${when}`;
}

/** "Completed … by …" for a done item, "Last done …" for a recurring one. */
export function todoItemCompletion(
  item: TodoItem,
  labels: TodoItemLabels,
): string | null {
  if (item.completed) {
    return completionLine(
      "Completed",
      item.completedAt,
      item.fieldEditors[TODO_ITEM_FIELDS.completedAt],
      labels,
    );
  }
  if (item.repeat === "" || item.lastCompletedAt.length === 0) return null;
  return completionLine(
    "Last done",
    item.lastCompletedAt,
    item.fieldEditors[TODO_ITEM_FIELDS.lastCompletedAt],
    labels,
  );
}
