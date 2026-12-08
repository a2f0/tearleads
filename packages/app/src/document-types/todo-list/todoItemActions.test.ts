import { expect, test } from "bun:test";
import { TODO_ITEM_FIELDS } from "@tearleads/app-domain/document-types/todo-list/todoItemFields";
import {
  planAddItem,
  planClearCompleted,
  planMoveItem,
  planRemoveItem,
  planSetParent,
  planToggleCompletion,
  type TodoRowWrite,
  todoParentCandidates,
  todoRepeatPatch,
} from "./todoItemActions";
import { todoModel, todoRow } from "./todoRows.testUtils";

// Saturday 2026-11-28, mid-morning local time.
const NOW = new Date(2026, 10, 28, 9, 30);

function updates(writes: ReadonlyArray<TodoRowWrite>) {
  return writes.map((write) =>
    write.type === "update" ? [write.id, write.patch] : [write.type],
  );
}

test("completing a top-level item completes its open subtasks with it", () => {
  const model = todoModel([
    todoRow("p", { order: "V", text: "Pack" }),
    todoRow("s1", { order: "G", parentId: "p", text: "Socks" }),
    todoRow("s2", {
      completedAt: "2026-11-27T08:00:00.000Z",
      order: "k",
      parentId: "p",
      text: "Charger",
    }),
  ]);
  const completedAt = NOW.toISOString();
  expect(updates(planToggleCompletion(model, "p", NOW))).toEqual([
    ["p", { completedAt }],
    ["s1", { completedAt }],
  ]);
});

test("reopening an item leaves its subtasks as they are", () => {
  const model = todoModel([
    todoRow("p", { completedAt: "2026-11-27T08:00:00.000Z", text: "Pack" }),
    todoRow("s", {
      completedAt: "2026-11-27T08:00:00.000Z",
      parentId: "p",
      text: "Socks",
    }),
  ]);
  expect(updates(planToggleCompletion(model, "p", NOW))).toEqual([
    ["p", { completedAt: "" }],
  ]);
});

test("completing a recurring item advances it and reopens its subtasks", () => {
  const model = todoModel([
    todoRow("weekly", {
      dueDate: "2026-11-23",
      order: "V",
      repeat: "weekly",
      text: "Clean the house",
    }),
    todoRow("s", {
      completedAt: "2026-11-24T08:00:00.000Z",
      parentId: "weekly",
      text: "Vacuum",
    }),
  ]);
  expect(updates(planToggleCompletion(model, "weekly", NOW))).toEqual([
    ["weekly", { dueDate: "2026-11-30", lastCompletedAt: NOW.toISOString() }],
    ["s", { completedAt: "" }],
  ]);
});

test("two peers completing the same occurrence write the same next due date", () => {
  const rows = [
    todoRow("daily", {
      dueDate: "2026-11-28",
      repeat: "daily",
      text: "Water plants",
    }),
  ];
  const first = planToggleCompletion(todoModel(rows), "daily", NOW);
  const second = planToggleCompletion(
    todoModel(rows),
    "daily",
    new Date(2026, 10, 28, 21, 0),
  );
  const dueOf = (writes: TodoRowWrite[]) =>
    writes[0]?.type === "update"
      ? writes[0].patch[TODO_ITEM_FIELDS.dueDate]
      : undefined;
  expect(dueOf(first)).toBe("2026-11-29");
  expect(dueOf(second)).toBe(dueOf(first));
});

test("new items append after every top-level item, done ones included", () => {
  const model = todoModel([
    todoRow("a", { order: "G", text: "A" }),
    todoRow("done", {
      completedAt: "2026-11-27T08:00:00.000Z",
      order: "k",
      text: "Done",
    }),
  ]);
  const write = planAddItem(model, { text: "  Milk  " });
  expect(write?.type).toBe("add");
  const fields = write?.type === "add" ? write.fields : {};
  expect(fields[TODO_ITEM_FIELDS.text]).toBe("Milk");
  expect(fields[TODO_ITEM_FIELDS.parentId]).toBe("");
  expect((fields[TODO_ITEM_FIELDS.order] ?? "") > "k").toBe(true);
  expect(planAddItem(model, { text: "   " })).toBeNull();
});

test("a subtask can only be added under a top-level item", () => {
  const model = todoModel([
    todoRow("p", { order: "V", text: "Parent" }),
    todoRow("s", { order: "V", parentId: "p", text: "Sub" }),
  ]);
  const write = planAddItem(model, { parentId: "p", text: "Another" });
  const fields = write?.type === "add" ? write.fields : {};
  expect(fields[TODO_ITEM_FIELDS.parentId]).toBe("p");
  expect((fields[TODO_ITEM_FIELDS.order] ?? "") > "V").toBe(true);
  expect(planAddItem(model, { parentId: "s", text: "Too deep" })).toBeNull();
  expect(planAddItem(model, { parentId: "gone", text: "Lost" })).toBeNull();
});

test("moving swaps an item past its visible neighbour", () => {
  const model = todoModel([
    todoRow("a", { order: "G", text: "A" }),
    todoRow("b", { order: "V", text: "B" }),
    todoRow("c", { order: "k", text: "C" }),
  ]);
  const writes = planMoveItem(model, "c", -1);
  expect(writes).toHaveLength(1);
  const order =
    writes[0]?.type === "update" ? writes[0].patch[TODO_ITEM_FIELDS.order] : "";
  expect((order ?? "") > "G" && (order ?? "") < "V").toBe(true);
  expect(planMoveItem(model, "a", -1)).toEqual([]);
  expect(planMoveItem(model, "c", 1)).toEqual([]);
});

test("a subtask moves among its parent's subtasks", () => {
  const model = todoModel([
    todoRow("p", { order: "V", text: "P" }),
    todoRow("s1", { order: "G", parentId: "p", text: "S1" }),
    todoRow("s2", { order: "V", parentId: "p", text: "S2" }),
  ]);
  const writes = planMoveItem(model, "s1", 1);
  const order =
    writes[0]?.type === "update" ? writes[0].patch[TODO_ITEM_FIELDS.order] : "";
  expect((order ?? "") > "V").toBe(true);
});

test("an item with subtasks cannot itself be nested", () => {
  const model = todoModel([
    todoRow("p", { order: "G", text: "P" }),
    todoRow("s", { order: "V", parentId: "p", text: "S" }),
    todoRow("q", { order: "k", text: "Q" }),
  ]);
  expect(todoParentCandidates(model, "p")).toEqual([]);
  expect(planSetParent(model, "p", "q")).toEqual([]);
  expect(todoParentCandidates(model, "q").map((item) => item.id)).toEqual([
    "p",
  ]);
});

test("nesting appends to the new parent; un-nesting lands after the old parent", () => {
  const model = todoModel([
    todoRow("p", { order: "G", text: "P" }),
    todoRow("s", { order: "V", parentId: "p", text: "S" }),
    todoRow("q", { order: "k", text: "Q" }),
  ]);
  const nest = planSetParent(model, "q", "p");
  expect(
    nest[0]?.type === "update" && nest[0].patch[TODO_ITEM_FIELDS.parentId],
  ).toBe("p");
  const unnest = planSetParent(model, "s", "");
  const patch = unnest[0]?.type === "update" ? unnest[0].patch : {};
  expect(patch[TODO_ITEM_FIELDS.parentId]).toBe("");
  expect(
    (patch[TODO_ITEM_FIELDS.order] ?? "") > "G" &&
      (patch[TODO_ITEM_FIELDS.order] ?? "") < "k",
  ).toBe(true);
});

test("removing a top-level item removes its subtasks", () => {
  const model = todoModel([
    todoRow("p", { order: "G", text: "P" }),
    todoRow("s", { parentId: "p", text: "S" }),
    todoRow("q", { order: "k", text: "Q" }),
  ]);
  expect(planRemoveItem(model, "p")).toEqual([
    { id: "p", type: "remove" },
    { id: "s", type: "remove" },
  ]);
  expect(planRemoveItem(model, "s")).toEqual([{ id: "s", type: "remove" }]);
});

test("clearing completed items keeps open work", () => {
  const done = "2026-11-27T08:00:00.000Z";
  const model = todoModel([
    todoRow("p", { completedAt: done, text: "P" }),
    todoRow("open-sub", { parentId: "p", text: "Still open" }),
    todoRow("done-sub", { completedAt: done, parentId: "p", text: "Done" }),
  ]);
  expect(
    planClearCompleted(model)
      .map((write) => (write.type === "remove" ? write.id : ""))
      .sort(),
  ).toEqual(["done-sub", "p"]);
});

test("no open work is put under a completed item", () => {
  const done = "2026-11-27T08:00:00.000Z";
  const model = todoModel([
    todoRow("p", { completedAt: done, order: "V", text: "Pack" }),
    todoRow("s", {
      completedAt: done,
      order: "G",
      parentId: "p",
      text: "Socks",
    }),
    todoRow("q", { order: "k", text: "Water plants" }),
  ]);
  // Reopening a subtask of a done item reopens the item with it.
  expect(updates(planToggleCompletion(model, "s", NOW))).toEqual([
    ["s", { completedAt: "" }],
    ["p", { completedAt: "" }],
  ]);
  // A done item is neither a parent to nest under nor one to add beneath.
  expect(todoParentCandidates(model, "q")).toEqual([]);
  expect(planSetParent(model, "q", "p")).toEqual([]);
  expect(planAddItem(model, { parentId: "p", text: "Charger" })).toBeNull();
});

test("making a completed item recur reopens it", () => {
  const model = todoModel([
    todoRow("a", { completedAt: "2026-11-27T08:00:00.000Z", order: "V" }),
    todoRow("b", { order: "k" }),
  ]);
  const done = model.itemsById.get("a");
  const open = model.itemsById.get("b");
  if (!done || !open) throw new Error("expected both items");
  expect(todoRepeatPatch(done, "weekly")).toEqual({
    [TODO_ITEM_FIELDS.completedAt]: "",
    [TODO_ITEM_FIELDS.repeat]: "weekly",
  });
  expect(todoRepeatPatch(done, "")).toEqual({ [TODO_ITEM_FIELDS.repeat]: "" });
  expect(todoRepeatPatch(open, "daily")).toEqual({
    [TODO_ITEM_FIELDS.repeat]: "daily",
  });
});

test("a subtask of a completed item still lists that item as its parent", () => {
  const done = "2026-11-27T08:00:00.000Z";
  const model = todoModel([
    todoRow("p", { completedAt: done, order: "G", text: "Pack" }),
    todoRow("s", { completedAt: done, order: "G", parentId: "p" }),
    todoRow("r", { completedAt: done, order: "V", text: "Return keys" }),
  ]);
  expect(todoParentCandidates(model, "s").map((item) => item.id)).toEqual([
    "p",
  ]);
  // Un-nesting still works from there.
  expect(updates(planSetParent(model, "s", ""))[0]).toEqual([
    "s",
    expect.objectContaining({ [TODO_ITEM_FIELDS.parentId]: "" }),
  ]);
});
