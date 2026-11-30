import { expect, test } from "bun:test";
import {
  createDocument,
  encodeVersionVector,
  exportUpdatesSince,
} from "@tearleads/loro";
import {
  normalizeStoredDocumentIcon,
  readStoredDocumentIcon,
  writeStoredDocumentIcon,
} from "./documentIcon";
import { createPendingUpdateFields } from "./documentSync";

test("normalizeStoredDocumentIcon accepts namespaced icon ids and rejects bare slugs or malformed values", () => {
  expect(normalizeStoredDocumentIcon("  Phosphor:Star  ")).toBe(
    "phosphor:star",
  );
  expect(normalizeStoredDocumentIcon("phosphor:number-circle-1")).toBe(
    "phosphor:number-circle-1",
  );
  expect(normalizeStoredDocumentIcon("theme:trash")).toBe("theme:trash");
  expect(normalizeStoredDocumentIcon("star")).toBeNull();
  expect(normalizeStoredDocumentIcon("phosphor:has spaces")).toBeNull();
  expect(normalizeStoredDocumentIcon("phosphor:bad/slug")).toBeNull();
  expect(normalizeStoredDocumentIcon("phosphor:<svg>")).toBeNull();
  expect(normalizeStoredDocumentIcon("")).toBeNull();
  expect(normalizeStoredDocumentIcon("   ")).toBeNull();
  expect(normalizeStoredDocumentIcon(null)).toBeNull();
  expect(normalizeStoredDocumentIcon(undefined)).toBeNull();
  expect(normalizeStoredDocumentIcon(42)).toBeNull();
});

test("writeStoredDocumentIcon writes, deduplicates, and deletes icon metadata without empty ops", async () => {
  const doc = await createDocument("doc-icon-test");
  try {
    expect(readStoredDocumentIcon(doc)).toBeNull();
    const initialVersion = encodeVersionVector(doc);

    // Clearing an unset icon is a no-op and emits no Loro ops.
    expect(writeStoredDocumentIcon(doc, null)).toBe(false);
    expect(writeStoredDocumentIcon(doc, "   ")).toBe(false);
    expect(encodeVersionVector(doc)).toBe(initialVersion);
    expect(
      createPendingUpdateFields(exportUpdatesSince(doc, initialVersion)),
    ).toBeNull();

    // Setting a custom icon stores the trimmed id.
    expect(writeStoredDocumentIcon(doc, "  phosphor:rocket-launch ")).toBe(
      true,
    );
    doc.commit();
    expect(readStoredDocumentIcon(doc)).toBe("phosphor:rocket-launch");
    expect(doc.getMap("metadata").get("icon")).toBe("phosphor:rocket-launch");

    // Re-setting the same id is a no-op.
    const afterSetVersion = encodeVersionVector(doc);
    expect(writeStoredDocumentIcon(doc, "phosphor:rocket-launch")).toBe(false);
    expect(encodeVersionVector(doc)).toBe(afterSetVersion);
    expect(
      createPendingUpdateFields(exportUpdatesSince(doc, afterSetVersion)),
    ).toBeNull();

    // Clearing removes the key from the metadata map rather than storing null/default.
    expect(writeStoredDocumentIcon(doc, null)).toBe(true);
    doc.commit();
    expect(readStoredDocumentIcon(doc)).toBeNull();
    expect(doc.getMap("metadata").get("icon")).toBeUndefined();

    // Clearing again is a no-op.
    const afterClearVersion = encodeVersionVector(doc);
    expect(writeStoredDocumentIcon(doc, null)).toBe(false);
    expect(encodeVersionVector(doc)).toBe(afterClearVersion);
    expect(
      createPendingUpdateFields(exportUpdatesSince(doc, afterClearVersion)),
    ).toBeNull();
  } finally {
    doc.free();
  }
});
