import { expect, test } from "bun:test";
import type { DocumentRowSummary } from "@tearleads/client-sdk";
import {
  extractDocumentSearchWithRust,
  projectDocumentWithRust,
} from "../../utils/rustDocumentProjector.testUtils";
import { TODO_LIST_DOCUMENT_KIND } from "./todoListDocumentDefinition";

function project(
  structuredFields: Record<string, string>,
  rows: DocumentRowSummary[] = [],
) {
  return projectDocumentWithRust({
    documentKind: TODO_LIST_DOCUMENT_KIND,
    rows,
    structuredFields,
    text: "",
  });
}

test("a to-do list projection keeps its name and description", () => {
  expect(project({}).title).toBe("Untitled to-do list");
  const fields = { description: "Before Friday", listName: "Errands" };
  expect(project(fields)).toMatchObject({
    fieldValidationIssues: [],
    structuredFields: fields,
    title: "Errands",
  });
});

test("the title is the list name, untitled when blank", () => {
  expect(project({ listName: "  Groceries " }).title).toBe("Groceries");
  expect(project({ listName: "   " }).title).toBe("Untitled to-do list");
});

test("malformed item cells are reported per row", () => {
  const projection = project({ listName: "List" }, [
    { fields: { dueDate: "2026-02-30", order: "V", text: "A" }, id: "a" },
    { fields: { priority: "urgent", repeat: "hourly", text: "B" }, id: "b" },
    { fields: { order: "V0", text: "C" }, id: "c" },
    {
      fields: { dueDate: "2026-12-01", priority: "high", repeat: "weekly" },
      id: "d",
    },
  ]);
  expect(projection.fieldValidationIssues.map((issue) => issue.field)).toEqual([
    "rows[0].dueDate",
    "rows[1].priority",
    "rows[1].repeat",
    "rows[2].order",
  ]);
});

test("search indexes the list and its items' text and notes", () => {
  const projection = extractDocumentSearchWithRust({
    attachments: [],
    documentKind: TODO_LIST_DOCUMENT_KIND,
    rows: [
      {
        fields: { assignee: "user-1", notes: "the big one", text: "Ladder" },
        id: "a",
      },
    ],
    structuredFields: { description: "Hardware store", listName: "Shopping" },
    text: "",
    title: "Shopping",
  });
  expect(projection.structuredText).toContain("Shopping");
  expect(projection.structuredText).toContain("Hardware store");
  expect(projection.structuredText).toContain("Ladder");
  expect(projection.structuredText).toContain("the big one");
  expect(projection.structuredText).not.toContain("user-1");
});
