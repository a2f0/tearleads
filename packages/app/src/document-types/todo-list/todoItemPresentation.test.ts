import { expect, test } from "bun:test";
import { TODO_ITEM_FIELDS } from "@tearleads/app-domain/document-types/todo-list/todoItemFields";
import { rowWritersByPeer } from "../../../test/helpers/rowWriters";
import {
  countOverdueTodoItems,
  type TodoItemLabels,
  todoItemChips,
  todoItemCompletion,
} from "./todoItemPresentation";
import { buildTodoListModel } from "./todoItems";
import { todoModel, todoRow } from "./todoRows.testUtils";

const ADA = "00000000-0000-4000-8000-00000000000b";
const AT = "2026-11-28T09:30:00.000Z";

// Only "peer-ada" is a verified writer; any other peer resolves to nobody.
const labels: TodoItemLabels = {
  labelFor: (userId) => (userId === ADA ? "Ada Lovelace" : userId),
  resolveRowWriter: rowWritersByPeer({ "peer-ada": ADA }),
  today: "2026-11-28",
};

function completion(
  fields: Readonly<Record<string, string>>,
  fieldEditors: Readonly<Record<string, string | null>>,
) {
  const item = todoModel([todoRow("a", fields, fieldEditors)]).itemsById.get(
    "a",
  );
  if (!item) throw new Error("expected the item");
  return todoItemCompletion(item, labels);
}

test("a completion names the verified writer of its cell", () => {
  expect(
    completion(
      { completedAt: AT, order: "V", text: "Buy milk" },
      { [TODO_ITEM_FIELDS.completedAt]: "peer-ada" },
    ),
  ).toMatch(/^Completed \d{4}-\d{2}-\d{2} \d{2}:\d{2} by Ada Lovelace$/u);
});

test("an unverified completion names nobody, whatever the row says", () => {
  // The text cell was written by the verified peer, the completion was not:
  // attribution follows the completion cell alone.
  const line = completion(
    { completedAt: AT, order: "V", text: "Ada Lovelace" },
    {
      [TODO_ITEM_FIELDS.completedAt]: "peer-mallory",
      [TODO_ITEM_FIELDS.text]: "peer-ada",
    },
  );
  expect(line).toMatch(/^Completed \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/u);
});

test("a recurring item shows when it was last done, and by whom", () => {
  expect(
    completion(
      { lastCompletedAt: AT, order: "V", repeat: "weekly", text: "Water" },
      { [TODO_ITEM_FIELDS.lastCompletedAt]: "peer-ada" },
    ),
  ).toMatch(/^Last done \d{4}-\d{2}-\d{2} \d{2}:\d{2} by Ada Lovelace$/u);
  expect(
    completion(
      { lastCompletedAt: "not a date", order: "V", repeat: "weekly" },
      {},
    ),
  ).toBeNull();
});

test("a completion still being saved names nobody yet", () => {
  // Ada reopened the item; this viewer's check-off has not landed.
  const row = todoRow(
    "a",
    { completedAt: "", order: "V", text: "Buy milk" },
    { [TODO_ITEM_FIELDS.completedAt]: "peer-ada" },
  );
  const staged = (_id: string, field: string, value: string) =>
    field === TODO_ITEM_FIELDS.completedAt ? AT : value;
  const item = buildTodoListModel([row], staged, "manual").itemsById.get("a");
  if (!item) throw new Error("expected the item");
  expect(todoItemCompletion(item, labels)).toMatch(
    /^Completed \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/u,
  );
});

test("chips format overdue, today, tomorrow, upcoming, priority, and subtask progress", () => {
  const model = todoModel([
    todoRow("overdue", { dueDate: "2026-11-27", order: "A", priority: "high" }),
    todoRow("today", { dueDate: "2026-11-28", order: "B" }),
    todoRow("tomorrow", {
      assignee: ADA,
      dueDate: "2026-11-29",
      order: "C",
      repeat: "weekly",
    }),
    todoRow("later", { dueDate: "2026-12-05", order: "D" }),
    todoRow("sub1", {
      completedAt: AT,
      dueDate: "2026-11-20",
      order: "E",
      parentId: "today",
    }),
    todoRow("sub2", {
      dueDate: "2026-11-25",
      order: "F",
      parentId: "today",
    }),
  ]);
  const get = (id: string) => {
    const item = model.itemsById.get(id);
    if (!item) throw new Error(`missing ${id}`);
    return item;
  };

  expect(todoItemChips(get("overdue"), [], labels)).toEqual([
    {
      className: "todo-chip--overdue",
      key: "due",
      kind: "overdue",
      text: "Overdue · 2026-11-27",
    },
    {
      className: "todo-chip--priority-high",
      key: "priority",
      kind: "priority",
      text: "High priority",
    },
  ]);

  expect(
    todoItemChips(get("today"), [get("sub1"), get("sub2")], labels),
  ).toEqual([
    {
      className: "todo-chip--today",
      key: "due",
      kind: "due",
      text: "Due today",
    },
    {
      className: undefined,
      key: "subtasks",
      kind: "subtasks",
      text: "1/2 subtasks",
    },
  ]);

  expect(todoItemChips(get("tomorrow"), [get("sub1")], labels)).toEqual([
    {
      className: "todo-chip--tomorrow",
      key: "due",
      kind: "due",
      text: "Due tomorrow",
    },
    {
      key: "repeat",
      kind: "repeat",
      text: "Repeats weekly",
    },
    {
      key: "assignee",
      kind: "assignee",
      text: "Assigned to Ada Lovelace",
    },
    {
      className: "todo-chip--subtasks-done",
      key: "subtasks",
      kind: "subtasks",
      text: "1/1 subtasks",
    },
  ]);

  expect(todoItemChips(get("later"), [], labels)).toEqual([
    {
      className: "todo-chip--upcoming",
      key: "due",
      kind: "due",
      text: "Due 2026-12-05",
    },
  ]);

  // Overdue counts open top-level items and open subtasks, skipping completed ones.
  expect(countOverdueTodoItems(model.itemsById.values(), labels.today)).toBe(2);
});
