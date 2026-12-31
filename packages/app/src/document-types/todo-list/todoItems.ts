import {
  isTodoPriority,
  TODO_ITEM_FIELDS,
  TODO_PRIORITY_RANK,
  type TodoPriority,
} from "@tearleads/app-domain/document-types/todo-list/todoItemFields";
import { compareOrderKeys } from "@tearleads/app-domain/document-types/todo-list/todoOrder";
import {
  isTodoRepeat,
  type TodoRepeat,
} from "@tearleads/app-domain/document-types/todo-list/todoRecurrence";
import type { DocumentRow } from "@tearleads/client-sdk";
import {
  type ReadTrackerRowCell,
  readTrackerRowCell,
  type TrackerRow,
  trackerRowMetadata,
} from "../shared/tracker/trackerRows";

export interface TodoItem extends TrackerRow {
  assignee: string;
  completed: boolean;
  completedAt: string;
  dueDate: string;
  lastCompletedAt: string;
  notes: string;
  order: string;
  parentId: string;
  priority: TodoPriority;
  repeat: TodoRepeat;
  text: string;
}

// A cell's verified writer is known only for its stored value: a cell still
// being saved shows no writer, never the previous value's.
function settledFieldEditors(
  row: DocumentRow,
  read: (field: string) => string,
): Record<string, string | null> {
  const editors = { ...row.fieldEditors };
  for (const field of Object.values(TODO_ITEM_FIELDS)) {
    if (read(field) !== (row.fields[field] ?? "")) editors[field] = null;
  }
  return editors;
}

function toTodoItems(
  rows: ReadonlyArray<DocumentRow>,
  readCell: ReadTrackerRowCell,
): TodoItem[] {
  return rows.map((row) => {
    const read = (field: string) => readTrackerRowCell(row, readCell, field);
    const completedAt = read(TODO_ITEM_FIELDS.completedAt);
    const priority = read(TODO_ITEM_FIELDS.priority);
    const repeat = read(TODO_ITEM_FIELDS.repeat);
    return {
      ...trackerRowMetadata(row),
      fieldEditors: settledFieldEditors(row, read),
      assignee: read(TODO_ITEM_FIELDS.assignee).trim(),
      completed: completedAt.trim().length > 0,
      completedAt,
      dueDate: read(TODO_ITEM_FIELDS.dueDate).trim(),
      lastCompletedAt: read(TODO_ITEM_FIELDS.lastCompletedAt),
      notes: read(TODO_ITEM_FIELDS.notes),
      order: read(TODO_ITEM_FIELDS.order),
      parentId: read(TODO_ITEM_FIELDS.parentId).trim(),
      // Unknown values from a newer or foreign writer read as unset; the
      // projector reports them as validation issues.
      priority: isTodoPriority(priority) ? priority : "",
      repeat: isTodoRepeat(repeat) ? repeat : "",
      text: read(TODO_ITEM_FIELDS.text),
    };
  });
}

export interface TodoNode {
  readonly item: TodoItem;
  readonly subtasks: ReadonlyArray<TodoItem>;
}

export type TodoSortMode = "due" | "manual" | "priority";

export interface TodoListModel {
  readonly completedCount: number;
  readonly done: ReadonlyArray<TodoNode>;
  readonly itemsById: ReadonlyMap<string, TodoItem>;
  readonly open: ReadonlyArray<TodoNode>;
  /** The top-level item an item is shown under, or null when it is top-level. */
  readonly rootIdOf: (id: string) => string | null;
  readonly totalCount: number;
}

export function compareManualOrder(left: TodoItem, right: TodoItem): number {
  const byKey = compareOrderKeys(left.order, right.order);
  if (byKey !== 0) return byKey;
  if (left.id === right.id) return 0;
  return left.id < right.id ? -1 : 1;
}

// Items without a due date follow every dated item.
function compareDueDates(left: TodoItem, right: TodoItem): number {
  if (left.dueDate === right.dueDate) return 0;
  if (left.dueDate.length === 0) return 1;
  if (right.dueDate.length === 0) return -1;
  return left.dueDate < right.dueDate ? -1 : 1;
}

const COMPARATORS: Readonly<
  Record<TodoSortMode, (left: TodoItem, right: TodoItem) => number>
> = {
  due: (left, right) =>
    compareDueDates(left, right) || compareManualOrder(left, right),
  manual: compareManualOrder,
  priority: (left, right) =>
    TODO_PRIORITY_RANK[right.priority] - TODO_PRIORITY_RANK[left.priority] ||
    compareDueDates(left, right) ||
    compareManualOrder(left, right),
};

// Most recently completed first, so an item checked off by mistake is at hand.
function compareCompletion(left: TodoItem, right: TodoItem): number {
  if (left.completedAt !== right.completedAt) {
    return left.completedAt > right.completedAt ? -1 : 1;
  }
  return compareManualOrder(left, right);
}

// Walks up from `item` to the nearest ancestor whose root is known, marking
// the first item without a parent (missing, itself, or closing a cycle) as
// top-level, then assigns roots on the way back down.
function resolveRootChain(
  item: TodoItem,
  itemsById: ReadonlyMap<string, TodoItem>,
  roots: Map<string, string | null>,
): void {
  const path: TodoItem[] = [];
  const onPath = new Set<string>();
  let current = item;
  while (!roots.has(current.id)) {
    if (onPath.has(current.id)) {
      roots.set(current.id, null);
      break;
    }
    const parent = itemsById.get(current.parentId);
    if (!parent || parent.id === current.id) {
      roots.set(current.id, null);
      break;
    }
    path.push(current);
    onPath.add(current.id);
    current = parent;
  }
  for (let index = path.length - 1; index >= 0; index -= 1) {
    const child = path[index];
    const parent = child ? itemsById.get(child.parentId) : undefined;
    if (!child || !parent || roots.has(child.id)) continue;
    roots.set(child.id, roots.get(parent.id) ?? parent.id);
  }
}

// One level of nesting. Concurrent edits can still leave an item whose parent
// is itself a subtask (two peers nesting at once), whose parent was deleted,
// or a cycle. An item shows under its nearest top-level ancestor; an item
// whose parent is gone is top-level and keeps its own subtasks; a cycle is cut
// at the item where the walk found it, the same on every peer because the row
// list's order converges.
function resolveRoots(
  itemsById: ReadonlyMap<string, TodoItem>,
): Map<string, string | null> {
  const roots = new Map<string, string | null>();
  for (const item of itemsById.values()) {
    resolveRootChain(item, itemsById, roots);
  }
  return roots;
}

export function buildTodoListModel(
  rows: ReadonlyArray<DocumentRow>,
  readCell: ReadTrackerRowCell,
  sortMode: TodoSortMode = "manual",
): TodoListModel {
  const items = toTodoItems(rows, readCell);
  const itemsById = new Map(items.map((item) => [item.id, item]));
  const roots = resolveRoots(itemsById);
  const subtasksByRoot = new Map<string, TodoItem[]>();
  const topLevel: TodoItem[] = [];
  for (const item of items) {
    const root = roots.get(item.id) ?? null;
    if (root === null) {
      topLevel.push(item);
    } else {
      const siblings = subtasksByRoot.get(root) ?? [];
      siblings.push(item);
      subtasksByRoot.set(root, siblings);
    }
  }
  const toNode = (item: TodoItem): TodoNode => ({
    item,
    subtasks: [...(subtasksByRoot.get(item.id) ?? [])].sort(compareManualOrder),
  });

  return {
    completedCount: items.filter((item) => item.completed).length,
    done: topLevel
      .filter((item) => item.completed)
      .sort(compareCompletion)
      .map(toNode),
    itemsById,
    open: topLevel
      .filter((item) => !item.completed)
      .sort(COMPARATORS[sortMode])
      .map(toNode),
    rootIdOf: (id) => roots.get(id) ?? null,
    totalCount: items.length,
  };
}

/** Whether a node (or any of its subtasks) is assigned to `userId`. */
export function isTodoNodeAssignedTo(node: TodoNode, userId: string): boolean {
  return (
    node.item.assignee === userId ||
    node.subtasks.some((subtask) => subtask.assignee === userId)
  );
}
