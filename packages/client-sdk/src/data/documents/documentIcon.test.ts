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

test("normalizeStoredDocumentIcon normalizes valid slugs and rejects invalid or oversized values", () => {
  expect(normalizeStoredDocumentIcon("  Star  ")).toBe("star");
  expect(normalizeStoredDocumentIcon("  Rocket-Launch ")).toBe("rocket-launch");
  expect(normalizeStoredDocumentIcon("number-circle-1")).toBe(
    "number-circle-1",
  );
  expect(normalizeStoredDocumentIcon("a".repeat(64))).toBe("a".repeat(64));
  expect(normalizeStoredDocumentIcon("a".repeat(65))).toBeNull();
  expect(normalizeStoredDocumentIcon("has spaces")).toBeNull();
  expect(normalizeStoredDocumentIcon("bad/slug")).toBeNull();
  expect(normalizeStoredDocumentIcon("-leading-dash")).toBeNull();
  expect(normalizeStoredDocumentIcon("double--dash")).toBeNull();
  expect(normalizeStoredDocumentIcon("<svg>")).toBeNull();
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

    // Setting a custom icon stores the trimmed slug.
    expect(writeStoredDocumentIcon(doc, "  rocket-launch ")).toBe(true);
    doc.commit();
    expect(readStoredDocumentIcon(doc)).toBe("rocket-launch");
    expect(doc.getMap("metadata").get("icon")).toBe("rocket-launch");

    // Re-setting the same slug is a no-op.
    const afterSetVersion = encodeVersionVector(doc);
    expect(writeStoredDocumentIcon(doc, "rocket-launch")).toBe(false);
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
