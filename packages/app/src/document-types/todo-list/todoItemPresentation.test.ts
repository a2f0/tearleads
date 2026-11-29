import { expect, test } from "bun:test";
import { TODO_ITEM_FIELDS } from "./todoItemFields";
import {
  type TodoItemLabels,
  todoItemCompletion,
} from "./todoItemPresentation";
import { buildTodoListModel } from "./todoItems";
import { todoModel, todoRow } from "./todoRows.testUtils";

const ADA = "00000000-0000-4000-8000-00000000000b";
const AT = "2026-11-28T09:30:00.000Z";

// Only "peer-ada" is a verified writer; any other peer resolves to nobody.
const labels: TodoItemLabels = {
  labelFor: (userId) => (userId === ADA ? "Ada Lovelace" : userId),
  resolveRowWriter: (peer) => (peer === "peer-ada" ? ADA : null),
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
