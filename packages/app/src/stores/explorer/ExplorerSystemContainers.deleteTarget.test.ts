import { expect, test } from "bun:test";
import { resolveExplorerDeleteTrashTarget } from "@tearleads/app-domain/stores/explorer/ExplorerSystemContainers";
import type { ContainerNode } from "@tearleads/client-sdk";
import { deriveOrganizationTrashSystemSlot } from "@tearleads/crypto";
import { createContainerNode } from "../../../test/helpers/explorer-store/containerNodeFixtures";

// Org-aware delete-to-trash resolution: a document under a foreign shared root
// must target THAT org's Trash, not the viewer's own Trash.
const VIEWER_ORG = "viewer-org";
const OWNER_ORG = "owner-org";
const VIEWER_TRASH_SLOT = deriveOrganizationTrashSystemSlot(VIEWER_ORG);

function orgTreeNodes(
  prefix: string,
  organizationId: string,
  folderName: string,
  trashSlot: string,
): ContainerNode[] {
  const rootId = `${prefix}-root`;
  return [
    createContainerNode(rootId, { name: "/", organizationId, parentId: null }),
    createContainerNode(`${prefix}-trash`, {
      name: "Trash",
      organizationId,
      parentId: rootId,
      systemSlot: trashSlot,
    }),
    createContainerNode(`${prefix}-folder`, {
      name: folderName,
      organizationId,
      parentId: rootId,
    }),
  ];
}

const viewerTreeNodes: ContainerNode[] = [
  ...orgTreeNodes("viewer", VIEWER_ORG, "Notes", VIEWER_TRASH_SLOT),
  ...orgTreeNodes(
    "owner",
    OWNER_ORG,
    "Shared",
    deriveOrganizationTrashSystemSlot(OWNER_ORG),
  ),
];

function resolveDelete(
  containerId: string,
  nodes: ReadonlyArray<ContainerNode> = viewerTreeNodes,
) {
  return resolveExplorerDeleteTrashTarget({
    containerId,
    currentOrganizationId: VIEWER_ORG,
    nodes,
    trashSystemSlot: VIEWER_TRASH_SLOT,
  });
}

test("delete resolves the viewer's own Trash for an own-org container", () => {
  expect(resolveDelete("viewer-folder")).toEqual({
    canFallBackToOwnTrash: true,
    trashContainerId: "viewer-trash",
  });
});

test("delete resolves the shared organization’s Trash after a display-name change", () => {
  const nodes = viewerTreeNodes.map((node) =>
    node.id === "owner-trash" ? { ...node, name: "Bin" } : node,
  );
  expect(resolveDelete("owner-folder", nodes)).toEqual({
    canFallBackToOwnTrash: false,
    trashContainerId: "owner-trash",
  });
});

test("delete never selects a foreign system child by its 'Trash' name", () => {
  // A renamed Contacts (any metadata writer can rename) listed before the real
  // Trash must not become the delete destination.
  const renamedContacts = createContainerNode("owner-contacts", {
    name: "Trash",
    organizationId: OWNER_ORG,
    parentId: "owner-root",
    systemSlot: "sys_v1_owner_contacts_hmac",
  });
  const ownerTrashIndex = viewerTreeNodes.findIndex(
    (node) => node.id === "owner-trash",
  );
  const nodes = [
    ...viewerTreeNodes.slice(0, ownerTrashIndex),
    renamedContacts,
    ...viewerTreeNodes.slice(ownerTrashIndex),
  ];
  expect(resolveDelete("owner-folder", nodes)).toEqual({
    canFallBackToOwnTrash: false,
    trashContainerId: "owner-trash",
  });
});

test.each([
  { systemSlot: VIEWER_TRASH_SLOT },
  { parentId: "owner-folder" },
  { organizationId: VIEWER_ORG },
])(
  "shared Trash requires the signed slot, data root, and organization to agree",
  (change) => {
    const nodes = viewerTreeNodes.map((node) =>
      node.id === "owner-trash" ? { ...node, ...change } : node,
    );
    expect(resolveDelete("owner-folder", nodes)).toEqual({
      canFallBackToOwnTrash: false,
      trashContainerId: null,
    });
  },
);

test("delete never falls back to the viewer's Trash when a foreign Trash is absent", () => {
  const withoutOwnerTrash = viewerTreeNodes.filter(
    (node) => node.id !== "owner-trash",
  );
  expect(resolveDelete("owner-folder", withoutOwnerTrash)).toEqual({
    canFallBackToOwnTrash: false,
    trashContainerId: null,
  });
});

test("delete skips an earlier metadata root when resolving another owned org's Trash", () => {
  const metadataRoot = createContainerNode("owner-metadata", {
    name: "Organization Metadata",
    organizationId: OWNER_ORG,
    parentId: null,
    systemSlot: "sys_v1_owner_metadata",
  });
  const nodes = [metadataRoot, ...viewerTreeNodes];
  expect(resolveDelete("owner-folder", nodes)).toEqual({
    canFallBackToOwnTrash: false,
    trashContainerId: "owner-trash",
  });
  expect(
    resolveDelete(
      "owner-folder",
      nodes.filter((node) => node.id !== "owner-root"),
    ),
  ).toEqual({ canFallBackToOwnTrash: false, trashContainerId: "owner-trash" });
});
