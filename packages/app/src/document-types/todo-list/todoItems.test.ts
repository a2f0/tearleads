import { expect, test } from "bun:test";
import { isTodoNodeAssignedTo } from "./todoItems";
import { todoModel, todoRow } from "./todoRows.testUtils";

const ids = (nodes: ReadonlyArray<{ item: { id: string } }>) =>
  nodes.map((node) => node.item.id);

test("items split into open and done, each in its own order", () => {
  const model = todoModel([
    todoRow("b", { order: "k", text: "Second" }),
    todoRow("a", { order: "G", text: "First" }),
    todoRow("old", {
      completedAt: "2026-11-01T10:00:00.000Z",
      order: "B",
      text: "Done earlier",
    }),
    todoRow("new", {
      completedAt: "2026-11-02T10:00:00.000Z",
      order: "z",
      text: "Done later",
    }),
  ]);
  expect(ids(model.open)).toEqual(["a", "b"]);
  // Most recently completed first.
  expect(ids(model.done)).toEqual(["new", "old"]);
  expect(model.totalCount).toBe(4);
  expect(model.completedCount).toBe(2);
});

test("tied order keys break by row id, the same on every peer", () => {
  const model = todoModel([
    todoRow("y", { order: "V", text: "Y" }),
    todoRow("x", { order: "V", text: "X" }),
  ]);
  expect(ids(model.open)).toEqual(["x", "y"]);
});

test("subtasks group under their parent in manual order", () => {
  const model = todoModel([
    todoRow("parent", { order: "V", text: "Trip" }),
    todoRow("s2", { order: "k", parentId: "parent", text: "Book hotel" }),
    todoRow("s1", { order: "G", parentId: "parent", text: "Book flight" }),
  ]);
  expect(ids(model.open)).toEqual(["parent"]);
  expect(model.open[0]?.subtasks.map((item) => item.id)).toEqual(["s1", "s2"]);
  expect(model.rootIdOf("s1")).toBe("parent");
  expect(model.rootIdOf("parent")).toBeNull();
});

test("a subtask of a subtask (concurrent nesting) shows under the top-level ancestor", () => {
  const model = todoModel([
    todoRow("top", { order: "V", text: "Top" }),
    todoRow("middle", { order: "V", parentId: "top", text: "Middle" }),
    todoRow("leaf", { order: "k", parentId: "middle", text: "Leaf" }),
  ]);
  expect(ids(model.open)).toEqual(["top"]);
  expect(model.open[0]?.subtasks.map((item) => item.id)).toEqual([
    "middle",
    "leaf",
  ]);
});

test("an item whose parent was deleted is top-level and keeps its subtasks", () => {
  const model = todoModel([
    todoRow("orphan", { order: "V", parentId: "gone", text: "Orphan" }),
    todoRow("child", { order: "V", parentId: "orphan", text: "Child" }),
  ]);
  expect(ids(model.open)).toEqual(["orphan"]);
  expect(model.open[0]?.subtasks.map((item) => item.id)).toEqual(["child"]);
});

test("a parent cycle is cut, and nothing disappears", () => {
  const model = todoModel([
    todoRow("a", { order: "G", parentId: "b", text: "A" }),
    todoRow("b", { order: "V", parentId: "a", text: "B" }),
    todoRow("self", { order: "k", parentId: "self", text: "Self" }),
  ]);
  const shown = model.open.flatMap((node) => [
    node.item.id,
    ...node.subtasks.map((item) => item.id),
  ]);
  expect(shown.sort()).toEqual(["a", "b", "self"]);
  expect(model.rootIdOf("self")).toBeNull();
});

test("due-date and priority sorts order open items without moving them", () => {
  const rows = [
    todoRow("none", { order: "G", text: "No date" }),
    todoRow("late", { dueDate: "2026-12-05", order: "V", priority: "high" }),
    todoRow("soon", { dueDate: "2026-12-01", order: "k", priority: "low" }),
  ];
  expect(ids(todoModel(rows, "due").open)).toEqual(["soon", "late", "none"]);
  expect(ids(todoModel(rows, "priority").open)).toEqual([
    "late",
    "soon",
    "none",
  ]);
  expect(ids(todoModel(rows, "manual").open)).toEqual(["none", "late", "soon"]);
});

test("unknown priority and repeat values read as unset", () => {
  const model = todoModel([
    todoRow("a", { priority: "urgent", repeat: "hourly", text: "A" }),
  ]);
  const item = model.itemsById.get("a");
  expect(item?.priority).toBe("");
  expect(item?.repeat).toBe("");
});

test("a node counts as assigned when it or a subtask is", () => {
  const model = todoModel([
    todoRow("p", { order: "V", text: "Parent" }),
    todoRow("s", { assignee: "user-1", parentId: "p", text: "Sub" }),
  ]);
  const [node] = model.open;
  if (!node) throw new Error("expected a node");
  expect(isTodoNodeAssignedTo(node, "user-1")).toBe(true);
  expect(isTodoNodeAssignedTo(node, "user-2")).toBe(false);
});
