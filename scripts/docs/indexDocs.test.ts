import { describe, expect, test } from "bun:test";
import { type DeclaredKey, unmatchedIndexItems } from "./indexDocs";

const columns = [
  { key: "organizationId", name: "organization_id" },
  { key: "objectId", name: "object_id" },
  { key: "systemSlot", name: "system_slot" },
];

const keys: readonly DeclaredKey[] = [
  { name: "objects_pkey", columns: ["object_id"], partial: false },
  {
    name: "objects_organization_object_idx",
    columns: ["organization_id", "object_id"],
    partial: false,
  },
  {
    name: "objects_slot_idx",
    columns: ["organization_id", "system_slot"],
    partial: true,
  },
];

function unmatched(...items: string[]): string[] {
  return unmatchedIndexItems(
    ["Objects.", "", "Indexes:", ...items, "", "Trailing prose."].join("\n"),
    columns,
    keys,
  );
}

describe("unmatchedIndexItems", () => {
  test("accepts items naming declared keys", () => {
    expect(
      unmatched(
        "- `objectId` is the primary key.",
        "- `(organizationId, object_id)` supports organization scans,",
        "  across wrapped lines.",
        "- `organizationId, systemSlot where systemSlot is not null` is unique.",
        "- `(organizationId, systemSlot) where systemSlot is not null` too.",
        "- `objects_organization_object_idx` named by its SQL name.",
      ),
    ).toEqual([]);
  });

  test("reports items naming no declared key", () => {
    expect(
      unmatched(
        "- `organizationId` alone is only a prefix.",
        "- `(objectId, organizationId)` has the wrong order.",
        "- `(organizationId, systemSlot)` omits the partial predicate.",
        "- `(organizationId, objectId) where objectId is not null` adds one.",
        "- `missingColumn` names no column.",
        "- Prose without a code span.",
      ),
    ).toEqual([
      "`organizationId`",
      "`(objectId, organizationId)`",
      "`(organizationId, systemSlot)`",
      "`(organizationId, objectId) where objectId is not null`",
      "`missingColumn`",
      "- Prose without a code span.",
    ]);
  });

  test("ignores a comment without an Indexes list", () => {
    expect(
      unmatchedIndexItems("Objects.\n\n- `nothing`: here.", columns, keys),
    ).toEqual([]);
  });
});
