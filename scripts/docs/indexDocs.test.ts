import { describe, expect, test } from "bun:test";
import { type DeclaredKey, unmatchedIndexItems } from "./indexDocs";

const columns = [
  { key: "organizationId", name: "organization_id" },
  { key: "objectId", name: "object_id" },
  { key: "parentId", name: "parent_id" },
  { key: "systemSlot", name: "system_slot" },
];

const keys: readonly DeclaredKey[] = [
  { name: "objects_pkey", columns: ["object_id"], where: null },
  {
    name: "objects_organization_object_idx",
    columns: ["organization_id", "object_id"],
    where: null,
  },
  {
    name: "objects_slot_idx",
    columns: ["organization_id", "system_slot"],
    where: '"system_slot" IS NOT NULL',
  },
  {
    name: "objects_root_idx",
    columns: ["organization_id"],
    where: '"parent_id" is null and "system_slot" is null',
  },
  {
    name: "objects_or_idx",
    columns: ["object_id"],
    where:
      '"parent_id" is null or "system_slot" is null and "object_id" is not null',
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
  test("accepts items naming declared keys and matching predicates", () => {
    expect(
      unmatched(
        "- `objectId` is the primary key.",
        "- `(organizationId, object_id)` supports organization scans,",
        "  across wrapped lines.",
        "- `organizationId, systemSlot where systemSlot is not null` is unique.",
        "- `(organizationId, systemSlot) where system_slot IS NOT NULL` too.",
        "- `organizationId where parentId and systemSlot are null` uses shorthand.",
        "- `organizationId where systemSlot is null and parentId is null` reorders conjuncts.",
        "- `objects_organization_object_idx` named by its SQL name.",
      ),
    ).toEqual([]);
  });

  test("reports items naming no declared key or a mismatched predicate", () => {
    expect(
      unmatched(
        "- `organizationId` alone is only a prefix.",
        "- `(objectId, organizationId)` has the wrong order.",
        "- `(organizationId, systemSlot)` omits the partial predicate.",
        "- `(organizationId, systemSlot) where systemSlot is null` inverts the predicate.",
        "- `(organizationId, systemSlot) where parentId is not null` names the wrong column.",
        "- `organizationId where parentId and systemSlot are not null` inverts shorthand.",
        "- `objectId where objectId is not null and parentId is null or systemSlot is null` misorders `or`.",
        "- `(organizationId, objectId) where objectId is not null` adds one.",
        "- `missingColumn` names no column.",
        "- Prose without a code span.",
      ),
    ).toEqual([
      "`organizationId`",
      "`(objectId, organizationId)`",
      "`(organizationId, systemSlot)`",
      "`(organizationId, systemSlot) where systemSlot is null`",
      "`(organizationId, systemSlot) where parentId is not null`",
      "`organizationId where parentId and systemSlot are not null`",
      "`objectId where objectId is not null and parentId is null or systemSlot is null`",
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
