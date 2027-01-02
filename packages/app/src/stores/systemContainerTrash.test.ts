import { expect, test } from "bun:test";
import { syncedContainerDocumentObjectSyncState } from "@tearleads/client-sdk";
import { deriveOrganizationTrashSystemSlot } from "@tearleads/crypto";
import { resolveDeleteToTrashTarget } from "./systemContainerTrash";

type ResolveInput = Parameters<typeof resolveDeleteToTrashTarget>[0];

const VIEWER_ORG = "viewer-org";
const VIEWER_ROOT = "viewer-root";
const OWNER_ORG = "owner-org";
const OWNER_ROOT = "owner-root";
const CUSTOM_ORG = "custom-org";
const CUSTOM_ROOT = "custom-root";
const VIEWER_TRASH_SLOT = "sys_v1_ccccccccccccccccccccccccccccccccccccccccccc";

function folder(
  id: string,
  organizationId: string,
  parentId: string | null,
  name = "/",
) {
  return {
    id,
    kind: "container" as const,
    name,
    organizationId,
    parentId,
    syncState: syncedContainerDocumentObjectSyncState,
  };
}

// Viewer's own org tree (root, Trash, a folder) plus a foreign shared root owned
// by owner-org with no reachable Trash — enough to exercise every branch of the
// resolve + lazy-ensure + no-op-under-trash core.
const VIEWER_TRASH = {
  ...folder("viewer-trash", VIEWER_ORG, VIEWER_ROOT, "Trash"),
  systemSlot: VIEWER_TRASH_SLOT,
};
const NODES_WITHOUT_TRASH = [
  folder(VIEWER_ROOT, VIEWER_ORG, null),
  folder("viewer-folder", VIEWER_ORG, VIEWER_ROOT, "Notes"),
  folder(OWNER_ROOT, OWNER_ORG, null),
  folder("owner-folder", OWNER_ORG, OWNER_ROOT, "Shared"),
];
const NODES = [VIEWER_TRASH, ...NODES_WITHOUT_TRASH];

// A shared org whose Trash claims the same slot as the viewer's own.
const CUSTOM_TRASH = {
  ...folder("custom-trash", CUSTOM_ORG, CUSTOM_ROOT, "Trash"),
  systemSlot: VIEWER_TRASH_SLOT,
};
const CUSTOM_ROOT_NODE = folder(CUSTOM_ROOT, CUSTOM_ORG, null);

/** Resolves for the viewer; `created` is what making their own Trash yields. */
async function resolveTrash(
  containerId: string,
  nodes: ResolveInput["nodes"],
  created: Awaited<ReturnType<ResolveInput["ensureOwnTrashContainer"]>> = {
    id: "must-not-be-used",
  },
) {
  let creations = 0;
  const result = await resolveDeleteToTrashTarget({
    containerId,
    currentOrganizationId: VIEWER_ORG,
    ensureOwnTrashContainer: async () => {
      creations += 1;
      return created;
    },
    nodes,
    trashSystemSlot: VIEWER_TRASH_SLOT,
  });
  return { creations, result };
}

test("resolves the viewer's own Trash without lazily creating one when it exists", async () => {
  expect(await resolveTrash("viewer-folder", NODES)).toEqual({
    creations: 0,
    result: { status: "target", trashContainerId: "viewer-trash" },
  });
});

test("lazily creates the viewer's own Trash when none is resolved", async () => {
  expect(
    await resolveTrash("viewer-folder", NODES_WITHOUT_TRASH, {
      id: "lazily-created-viewer-trash",
    }),
  ).toEqual({
    creations: 1,
    result: {
      status: "target",
      trashContainerId: "lazily-created-viewer-trash",
    },
  });
});

test("a fresh device reports Trash as unavailable until sync instead of no-op", async () => {
  // Before the root projection verifies, ensureSystemContainer has no root to
  // hang the Trash on and resolves null; the caller must be told why.
  expect(
    await resolveTrash("viewer-folder", NODES_WITHOUT_TRASH, null),
  ).toEqual({
    creations: 1,
    result: { reason: "awaiting-sync", status: "unavailable" },
  });
});

test("a Trash the viewer cannot write to is not a target, though just created", async () => {
  expect(
    await resolveTrash("viewer-folder", NODES_WITHOUT_TRASH, {
      effectiveAccessLevel: "read",
      id: "read-only-trash",
    }),
  ).toEqual({
    creations: 1,
    result: { reason: "trash-not-writable", status: "unavailable" },
  });
});

test("uses the logical current org when the source is missing and Trash slots collide", async () => {
  expect(
    await resolveTrash("missing-source-container", [
      CUSTOM_ROOT_NODE,
      CUSTOM_TRASH,
      ...NODES,
    ]),
  ).toEqual({
    creations: 0,
    result: { status: "target", trashContainerId: "viewer-trash" },
  });
});

test("does not select another org's Trash when the source and own Trash are missing", async () => {
  expect(
    await resolveTrash(
      "missing-source-container",
      [CUSTOM_ROOT_NODE, CUSTOM_TRASH, ...NODES_WITHOUT_TRASH],
      null,
    ),
  ).toEqual({
    creations: 1,
    result: { reason: "awaiting-sync", status: "unavailable" },
  });
});

test("never falls back to the viewer's Trash for a foreign-org container with no Trash", async () => {
  expect(await resolveTrash("owner-folder", NODES)).toEqual({
    creations: 0,
    result: { reason: "foreign-trash-unverified", status: "unavailable" },
  });
});

test.each(["read", "write", "admin", undefined] as const)(
  "a shared organization's signed Trash has effective access %s",
  async (access) => {
    expect(
      await resolveTrash("custom-folder", [
        folder("custom-folder", CUSTOM_ORG, CUSTOM_ROOT, "Projects"),
        CUSTOM_ROOT_NODE,
        {
          ...CUSTOM_TRASH,
          effectiveAccessLevel: access,
          systemSlot: deriveOrganizationTrashSystemSlot(CUSTOM_ORG),
        },
        ...NODES,
      ]),
    ).toEqual({
      creations: 0,
      result:
        access === "write" || access === "admin"
          ? { status: "target", trashContainerId: "custom-trash" }
          : { reason: "trash-not-writable", status: "unavailable" },
    });
  },
);

test("no-ops when the document already lives under Trash", async () => {
  expect(await resolveTrash("viewer-trash", NODES)).toEqual({
    creations: 0,
    result: { status: "already-in-trash" },
  });
});
