import { TODO_ITEM_FIELDS } from "@tearleads/app-domain/document-types/todo-list/todoItemFields";
import {
  compareOrderKeys,
  orderKeyBetween,
  planOrderPlacement,
} from "@tearleads/app-domain/document-types/todo-list/todoOrder";
import {
  localDateOnly,
  nextTodoOccurrence,
} from "@tearleads/app-domain/document-types/todo-list/todoRecurrence";
import {
  compareManualOrder,
  type TodoItem,
  type TodoListModel,
} from "./todoItems";

// Each user action is planned as plain row writes against the current model,
// so the rules (what completing a parent does, where a moved item lands) are
// testable without a store. The store applies each write as its own merge-safe
// mutation; none of them depends on another having landed first.
export type TodoRowWrite =
  | {
      readonly fields: Readonly<Record<string, string>>;
      readonly type: "add";
    }
  | {
      readonly id: string;
      readonly patch: Readonly<Record<string, string>>;
      readonly type: "update";
    }
  | { readonly id: string; readonly type: "remove" };

function update(
  id: string,
  patch: Readonly<Record<string, string>>,
): TodoRowWrite {
  return { id, patch, type: "update" };
}

function subtasksOf(model: TodoListModel, item: TodoItem): TodoItem[] {
  if (model.rootIdOf(item.id) !== null) return [];
  return [...model.itemsById.values()]
    .filter((candidate) => model.rootIdOf(candidate.id) === item.id)
    .sort(compareManualOrder);
}

function topLevelItems(model: TodoListModel): TodoItem[] {
  return [...model.itemsById.values()]
    .filter((item) => model.rootIdOf(item.id) === null)
    .sort(compareManualOrder);
}

/**
 * The patch for choosing how an item repeats. A recurring item is never done,
 * so making a completed item recur reopens it.
 */
export function todoRepeatPatch(
  item: TodoItem,
  repeat: string,
): Readonly<Record<string, string>> {
  return repeat !== "" && item.completed
    ? { [TODO_ITEM_FIELDS.completedAt]: "", [TODO_ITEM_FIELDS.repeat]: repeat }
    : { [TODO_ITEM_FIELDS.repeat]: repeat };
}

/**
 * Check an item off, or reopen it. Completing a top-level item completes its
 * open subtasks with it, so no open work hides in the Done section. A
 * recurring item is never "done": completing it moves its due date to the
 * next occurrence, records the completion, and reopens its subtasks for the
 * next round. Two peers completing the same occurrence on the same local day
 * write the same next due date, so the item still advances once; peers on
 * different local days (time zones, either side of midnight) can compute
 * different dates, and the later write wins.
 */
export function planToggleCompletion(
  model: TodoListModel,
  id: string,
  now: Date,
): TodoRowWrite[] {
  const item = model.itemsById.get(id);
  if (!item) return [];
  if (item.completed) {
    // Reopening a subtask of a done item reopens the item too, so the open
    // subtask does not stay folded under Done.
    const rootId = model.rootIdOf(id);
    const root = rootId === null ? undefined : model.itemsById.get(rootId);
    return [
      update(id, { [TODO_ITEM_FIELDS.completedAt]: "" }),
      ...(root?.completed
        ? [update(root.id, { [TODO_ITEM_FIELDS.completedAt]: "" })]
        : []),
    ];
  }

  const completedAt = now.toISOString();
  const subtasks = subtasksOf(model, item);
  if (item.repeat !== "") {
    return [
      update(id, {
        [TODO_ITEM_FIELDS.dueDate]: nextTodoOccurrence(
          item.dueDate,
          item.repeat,
          localDateOnly(now),
        ),
        [TODO_ITEM_FIELDS.lastCompletedAt]: completedAt,
      }),
      ...subtasks
        .filter((subtask) => subtask.completed)
        .map((subtask) =>
          update(subtask.id, { [TODO_ITEM_FIELDS.completedAt]: "" }),
        ),
    ];
  }

  return [
    update(id, { [TODO_ITEM_FIELDS.completedAt]: completedAt }),
    ...subtasks
      .filter((subtask) => !subtask.completed)
      .map((subtask) =>
        update(subtask.id, { [TODO_ITEM_FIELDS.completedAt]: completedAt }),
      ),
  ];
}

const NEW_ITEM_PLACEHOLDER_ID = "\0new";

/**
 * A new item at the end of its siblings: the top-level items, or the subtasks
 * of `parentId` when that names a top-level item. A parent that is itself a
 * subtask (or gone) is refused so the list stays one level deep, and so is a
 * completed parent, so no open work is added under Done. `after` is
 * the last key this view handed out among those siblings: an add whose row has
 * not reached the model yet must still sort before the next one.
 */
export function planAddItem(
  model: TodoListModel,
  input: {
    readonly after?: string | undefined;
    readonly fields?: Readonly<Record<string, string>> | undefined;
    readonly parentId?: string | undefined;
    readonly text: string;
  },
): TodoRowWrite | null {
  const text = input.text.trim();
  if (text.length === 0) return null;
  const parentId = input.parentId ?? "";
  const parent = model.itemsById.get(parentId);
  if (
    parentId !== "" &&
    (!parent || parent.completed || model.rootIdOf(parentId) !== null)
  ) {
    return null;
  }
  const siblings = parent ? subtasksOf(model, parent) : topLevelItems(model);
  const [placement] = planOrderPlacement(
    siblings,
    siblings.length,
    NEW_ITEM_PLACEHOLDER_ID,
  );
  const planned = placement?.order ?? "";
  const order =
    input.after !== undefined && compareOrderKeys(input.after, planned) >= 0
      ? orderKeyBetween(input.after, null)
      : planned;
  return {
    fields: {
      ...input.fields,
      [TODO_ITEM_FIELDS.order]: order,
      [TODO_ITEM_FIELDS.parentId]: parentId,
      [TODO_ITEM_FIELDS.text]: text,
    },
    type: "add",
  };
}

function placementWrites(
  siblings: ReadonlyArray<TodoItem>,
  index: number,
  movingId: string,
  extra: Readonly<Record<string, string>> = {},
): TodoRowWrite[] {
  return planOrderPlacement(
    siblings.filter((sibling) => sibling.id !== movingId),
    index,
    movingId,
  ).map((write) =>
    update(write.id, {
      ...(write.id === movingId ? extra : {}),
      [TODO_ITEM_FIELDS.order]: write.order,
    }),
  );
}

/**
 * Move an item one place up or down among the siblings the viewer sees in
 * manual order: the open top-level items, or its parent's subtasks.
 */
export function planMoveItem(
  model: TodoListModel,
  id: string,
  direction: -1 | 1,
): TodoRowWrite[] {
  const item = model.itemsById.get(id);
  if (!item) return [];
  const rootId = model.rootIdOf(id);
  const root = rootId === null ? undefined : model.itemsById.get(rootId);
  const siblings = root
    ? subtasksOf(model, root)
    : model.open.map((node) => node.item);
  const index = siblings.findIndex((sibling) => sibling.id === id);
  const target = index + direction;
  if (index < 0 || target < 0 || target >= siblings.length) return [];
  return placementWrites(siblings, target, id);
}

/** The top-level items `id` may be nested under: none when it has subtasks. */
export function todoParentCandidates(
  model: TodoListModel,
  id: string,
): TodoItem[] {
  const item = model.itemsById.get(id);
  if (!item || (model.rootIdOf(id) === null && subtasksOf(model, item).length))
    return [];
  // A completed item takes no new subtasks: open work would fold under Done.
  // The current parent stays listed so the picker shows it and can un-nest.
  const rootId = model.rootIdOf(id);
  return topLevelItems(model).filter(
    (candidate) =>
      candidate.id !== id && (!candidate.completed || candidate.id === rootId),
  );
}

/**
 * Nest an item under a top-level item (appended to its subtasks), or with an
 * empty `parentId` make it top-level again, placed right after its former
 * parent.
 */
export function planSetParent(
  model: TodoListModel,
  id: string,
  parentId: string,
): TodoRowWrite[] {
  const item = model.itemsById.get(id);
  if (!item) return [];
  const currentRoot = model.rootIdOf(id);
  if (parentId === "") {
    if (currentRoot === null) return [];
    const siblings = topLevelItems(model);
    const after = siblings.findIndex((sibling) => sibling.id === currentRoot);
    return placementWrites(siblings, after + 1, id, {
      [TODO_ITEM_FIELDS.parentId]: "",
    });
  }
  if (parentId === currentRoot) return [];
  const parent = todoParentCandidates(model, id).find(
    (candidate) => candidate.id === parentId,
  );
  if (!parent) return [];
  const siblings = subtasksOf(model, parent);
  return placementWrites(siblings, siblings.length, id, {
    [TODO_ITEM_FIELDS.parentId]: parentId,
  });
}

/** Remove an item; removing a top-level item removes its subtasks too. */
export function planRemoveItem(
  model: TodoListModel,
  id: string,
): TodoRowWrite[] {
  const item = model.itemsById.get(id);
  if (!item) return [];
  return [item, ...subtasksOf(model, item)].map((removed) => ({
    id: removed.id,
    type: "remove",
  }));
}

/**
 * Remove every completed item. An open subtask of a completed item is kept and
 * shows at the top level, so clearing never deletes open work.
 */
export function planClearCompleted(model: TodoListModel): TodoRowWrite[] {
  return [...model.itemsById.values()]
    .filter((item) => item.completed)
    .map((item) => ({ id: item.id, type: "remove" }));
}
