// The item cells and their enumerations, kept free of app imports so the
// document definition (loaded by the projector registry) can use them.

// Every item cell is a string, like every row cell. An item is open while
// `completedAt` is empty; a recurring item stays open and records its last
// completion in `lastCompletedAt` instead. Who completed an item is the
// verified writer of that cell, never a self-attested name stored in the row.
export const TODO_ITEM_FIELDS = {
  assignee: "assignee",
  completedAt: "completedAt",
  dueDate: "dueDate",
  lastCompletedAt: "lastCompletedAt",
  notes: "notes",
  order: "order",
  parentId: "parentId",
  priority: "priority",
  repeat: "repeat",
  text: "text",
} as const;

export const TODO_PRIORITY_OPTIONS = [
  { label: "No priority", value: "" },
  { label: "Low", value: "low" },
  { label: "Medium", value: "medium" },
  { label: "High", value: "high" },
] as const;

export type TodoPriority = (typeof TODO_PRIORITY_OPTIONS)[number]["value"];

export const TODO_PRIORITY_RANK: Readonly<Record<TodoPriority, number>> = {
  "": 0,
  low: 1,
  medium: 2,
  high: 3,
};

export function isTodoPriority(value: string): value is TodoPriority {
  return Object.hasOwn(TODO_PRIORITY_RANK, value);
}

export function todoPriorityLabel(priority: TodoPriority): string {
  return (
    TODO_PRIORITY_OPTIONS.find((option) => option.value === priority)?.label ??
    ""
  );
}
