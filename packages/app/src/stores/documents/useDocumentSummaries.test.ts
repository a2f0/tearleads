import { expect, test } from "bun:test";
import type { DocumentSummary } from "@tearleads/client-sdk";
import { mergeDocumentSummary } from "./useDocumentSummaries";

function makeSummary(
  overrides: Partial<DocumentSummary> = {},
): DocumentSummary {
  return {
    containerId: "container-1",
    documentId: "remote-1",
    documentKind: "note",
    id: "doc-1",
    title: "First Note",
    updatedAt: "2026-06-01T00:00:00.000Z",
    ...overrides,
  };
}

test("mergeDocumentSummary preserves array identity on unrelated-kind or identical updates", () => {
  const note = makeSummary();
  const initial: ReadonlyArray<DocumentSummary> = [note];

  // Unrelated kind not present in the current list must be a no-op.
  const contact = makeSummary({
    documentKind: "contact",
    id: "contact-1",
    title: "Alice",
  });
  expect(mergeDocumentSummary(initial, contact, "note")).toBe(initial);

  // Identical summary for an existing item must be a no-op.
  expect(mergeDocumentSummary(initial, makeSummary(), "note")).toBe(initial);

  // Updated title produces a new array with the updated summary.
  const updated = mergeDocumentSummary(
    initial,
    makeSummary({ title: "Renamed Note" }),
    "note",
  );
  expect(updated).not.toBe(initial);
  expect(updated[0]?.title).toBe("Renamed Note");

  // Re-typed existing item is removed from the kind-filtered list.
  const removed = mergeDocumentSummary(
    updated,
    makeSummary({ documentKind: "contact" }),
    "note",
  );
  expect(removed).toEqual([]);
});
