import { expect, test } from "bun:test";
import type { ContainerNode, DocumentSummary } from "@tearleads/client-sdk";
import {
  createExplorerOrphanedDocumentsNode,
  EXPLORER_ORPHANED_DOCUMENTS_ID,
} from "../../../stores/explorer/orphanedDocuments";
import { createCanonicalSelfContactIdentity } from "./canonicalSelfContact.testUtils";
import {
  containerNode,
  createTestRulesContext,
  TRASH_SLOT,
} from "./containerRules.testUtils";
import {
  createExplorerTargetLookups,
  getDocumentCopyTargetOptions,
  getDocumentMoveTargetOptions,
  getMoveTargetOptions,
} from "./targetOptions";

const rulesContext = createTestRulesContext({
  contactsContainerId: null,
  contactsSystemSlot: null,
  selfContactIdentity: await createCanonicalSelfContactIdentity("fingerprint"),
});

const nodes: ReadonlyArray<ContainerNode> = [
  containerNode({ id: "root", name: "/", parentId: null }),
  ...[
    { id: "trash", name: "Trash", systemSlot: TRASH_SLOT },
    { id: "folder-a", name: "Folder A" },
    { id: "folder-b", name: "Folder B" },
  ].map((folder) => containerNode({ parentId: "root", ...folder })),
];

test("container move excludes Trash as a destination (no child containers allowed)", () => {
  const optionIds = getMoveTargetOptions(
    nodes,
    "folder-a",
    createExplorerTargetLookups(nodes, []),
    rulesContext,
  ).map((option) => option.id);

  // Regression: container move used to ignore the destination's
  // protectFromChildContainerCreation rule, letting a folder be moved into
  // Trash (and so become an un-purgeable nested folder). Trash must not appear.
  expect(optionIds).not.toContain("trash");
  expect(optionIds).toContain("folder-b");
  expect(optionIds).toContain("root");
});

function docSummary(
  overrides: Partial<DocumentSummary> & Pick<DocumentSummary, "id">,
): DocumentSummary {
  return {
    containerId: "folder-a",
    documentId: `remote-${overrides.id}`,
    documentKind: "note",
    title: overrides.id,
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

test("restore move options exclude Trash and folders nested under Trash", () => {
  const extendedNodes = [
    ...nodes,
    containerNode({ id: "trashed-sub", name: "Old", parentId: "trash" }),
  ];
  const doc = docSummary({ id: "note-1", containerId: "trash" });
  const restoreIds = getDocumentMoveTargetOptions(
    extendedNodes,
    doc.id,
    createExplorerTargetLookups(extendedNodes, [doc]),
    rulesContext,
    new Map(),
    { excludeTrash: true },
  ).map((option) => option.id);

  expect(restoreIds).not.toContain("trash");
  expect(restoreIds).not.toContain("trashed-sub");
  expect(restoreIds).toContain("folder-a");
});

test("copy targets stay in-org when writable folders exist and allow cross-org salvage for orphans or read-only foreign shares", () => {
  const allNodes = [
    ...nodes,
    containerNode({
      effectiveAccessLevel: "read",
      id: "foreign-ro",
      organizationId: "org-foreign",
      parentId: null,
    }),
    containerNode({
      id: "org-2-root",
      organizationId: "org-2",
      parentId: null,
    }),
    createExplorerOrphanedDocumentsNode("org-1", "Recovery"),
  ];
  const placed = docSummary({ id: "placed", containerId: "folder-a" });
  const foreign = docSummary({ id: "foreign", containerId: "foreign-ro" });
  const orphan = docSummary({ id: "orphan", containerId: null });
  const lookups = createExplorerTargetLookups(allNodes, [
    placed,
    foreign,
    orphan,
  ]);
  const copyIds = (docId: string) =>
    getDocumentCopyTargetOptions(allNodes, docId, lookups, rulesContext).map(
      (option) => option.id,
    );

  expect(copyIds(placed.id)).toContain("folder-b");
  expect(copyIds(placed.id)).not.toContain("org-2-root");
  expect(copyIds(placed.id)).not.toContain("trash");
  expect(copyIds(placed.id)).not.toContain(EXPLORER_ORPHANED_DOCUMENTS_ID);
  expect(copyIds(foreign.id)).toEqual(
    expect.arrayContaining(["folder-a", "org-2-root"]),
  );
  expect(copyIds(orphan.id)).toEqual(
    expect.arrayContaining(["folder-a", "org-2-root"]),
  );
});
