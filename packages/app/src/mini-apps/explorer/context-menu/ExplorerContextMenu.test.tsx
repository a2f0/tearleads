import { afterEach, expect, test } from "bun:test";
import {
  type ContainerItemRow,
  type ContainerNode,
  syncedContainerDocumentObjectSyncState,
} from "@tearleads/client-sdk";
import { deriveOrganizationTrashSystemSlot } from "@tearleads/crypto";
import type { ContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { type MouseEvent, useRef } from "react";
import { EXPLORER_ORPHANED_DOCUMENTS_ID } from "../../../stores/explorer/orphanedDocuments";
import { createCanonicalSelfContactIdentity } from "../model/canonicalSelfContact.testUtils";
import {
  createExplorerContainerRulesContext,
  type ExplorerContainerRulesContext,
} from "../model/containerRules";
import {
  type ExplorerContextMenuState,
  useExplorerContextMenu,
} from "./ExplorerContextMenu";

afterEach(() => cleanup());

const selfContactIdentity =
  await createCanonicalSelfContactIdentity("fingerprint");
const emptyRulesContext = createExplorerContainerRulesContext({
  contactsContainerId: null,
  contactsSystemSlot: null,
  currentOrganizationId: "org-1",
  selfContactIdentity,
  trashSystemSlot: null,
});

const rootNode: ContainerNode = {
  id: "root-container",
  effectiveAccessLevel: "admin",
  kind: "container",
  name: "/",
  organizationId: "org-1",
  parentId: null,
  syncState: syncedContainerDocumentObjectSyncState,
};

const contactsNode: ContainerNode = {
  ...rootNode,
  id: "contacts-container",
  name: "Contacts",
  parentId: rootNode.id,
  systemSlot: "contacts-slot",
};

const trashNode: ContainerNode = {
  ...rootNode,
  id: "trash-container",
  name: "Trash",
  parentId: rootNode.id,
  systemSlot: "trash-slot",
};

// A user folder that has been moved into Trash. Carries no system slot of its
// own, so it is a purge candidate while the Trash bin itself is not.
const trashChildNode: ContainerNode = {
  ...rootNode,
  id: "trashed-folder",
  name: "Trashed Folder",
  parentId: trashNode.id,
};

// A normal user folder under root: the one node that IS a move-to-trash
// candidate (writable, non-system, not already under Trash).
const userFolderNode: ContainerNode = {
  ...rootNode,
  id: "user-folder",
  name: "User Folder",
  parentId: rootNode.id,
};

// Somebody shared this one for writing. The folder that it is in stays hidden.
const sharedForWriting: ContainerNode = {
  ...userFolderNode,
  effectiveAccessLevel: "write",
  id: "shared-for-writing",
  parentId: "hidden-root",
};

const systemRulesContext = createExplorerContainerRulesContext({
  contactsContainerId: contactsNode.id,
  contactsSystemSlot: "contacts-slot",
  currentOrganizationId: "org-1",
  selfContactIdentity,
  trashSystemSlot: "trash-slot",
});

const folderRow: ContainerItemRow = {
  createdAt: null,
  id: "child-container",
  itemKind: "container",
  name: "Child",
  syncState: syncedContainerDocumentObjectSyncState,
  updatedAt: null,
};

const documentRow: ContainerItemRow = {
  avatar: null,
  containerId: "root-container",
  createdAt: null,
  documentId: "doc-1",
  documentKind: "note",
  itemKind: "document",
  localId: "doc-local-1",
  name: "Note",
  syncState: syncedContainerDocumentObjectSyncState,
  updatedAt: null,
};

function ItemContextMenuHarness(params: {
  navigations: Array<string | null>;
  openedTargets: Array<ExplorerContextMenuState["id"]>;
  row: ContainerItemRow;
}) {
  const { navigations, openedTargets } = params;
  const rowRef = useRef(params.row);
  const { contextMenu, handleItemContextMenu } = useExplorerContextMenu(
    [rootNode],
    (id) => navigations.push(id),
    emptyRulesContext,
    null,
    null,
  );

  if (contextMenu && !openedTargets.includes(contextMenu.id)) {
    openedTargets.push(contextMenu.id);
  }

  return (
    <button
      type="button"
      onClick={(event: MouseEvent<HTMLButtonElement>) =>
        handleItemContextMenu(event, rowRef.current)
      }
    >
      open
    </button>
  );
}

function ContainerContextMenuVariantHarness(params: {
  nodeId: string;
  nodes?: ReadonlyArray<ContainerNode>;
  rulesContext?: ExplorerContainerRulesContext;
  trashContainerId?: string | null;
  trashSystemSlot?: ContainerSystemSlot | null;
}) {
  const {
    canMoveToTrashContextMenuNode,
    canPurgeContextMenuNode,
    containerContextMenuVariant,
    handleContainerContextMenu,
  } = useExplorerContextMenu(
    params.nodes ?? [
      rootNode,
      contactsNode,
      trashNode,
      trashChildNode,
      userFolderNode,
      sharedForWriting,
    ],
    () => {},
    params.rulesContext ?? systemRulesContext,
    params.trashContainerId === undefined
      ? trashNode.id
      : params.trashContainerId,
    params.trashSystemSlot === undefined
      ? "trash-slot"
      : params.trashSystemSlot,
  );

  return (
    <>
      <button
        type="button"
        onContextMenu={(event: MouseEvent<HTMLButtonElement>) =>
          handleContainerContextMenu(event, params.nodeId)
        }
      >
        open
      </button>
      <output aria-label="Container context menu variant">
        {containerContextMenuVariant}
      </output>
      <output aria-label="Can purge context menu node">
        {String(canPurgeContextMenuNode)}
      </output>
      <output aria-label="Can move to trash context menu node">
        {String(canMoveToTrashContextMenuNode)}
      </output>
    </>
  );
}

function openContainerContextMenu(
  params: Parameters<typeof ContainerContextMenuVariantHarness>[0],
) {
  const view = render(<ContainerContextMenuVariantHarness {...params} />);
  try {
    fireEvent.contextMenu(view.getByRole("button", { name: "open" }));
    return {
      canMoveToTrash: view.getByLabelText("Can move to trash context menu node")
        .textContent,
      canPurge: view.getByLabelText("Can purge context menu node").textContent,
      variant: view.getByLabelText("Container context menu variant")
        .textContent,
    };
  } finally {
    cleanup();
  }
}

test("container context menu variant distinguishes contacts from other system containers", () => {
  expect(openContainerContextMenu({ nodeId: contactsNode.id }).variant).toBe(
    "contacts",
  );
  expect(openContainerContextMenu({ nodeId: trashNode.id }).variant).toBe(
    "system",
  );
  expect(openContainerContextMenu({ nodeId: rootNode.id }).variant).toBe(
    "default",
  );
});

test("container purge gate offers Delete Forever only for a user folder under trash", () => {
  // A user folder nested in Trash is purgeable, but Trash itself, normal
  // folders, and write-only collaborators are not.
  expect(openContainerContextMenu({ nodeId: trashChildNode.id }).canPurge).toBe(
    "true",
  );
  expect(openContainerContextMenu({ nodeId: trashNode.id }).canPurge).toBe(
    "false",
  );
  expect(openContainerContextMenu({ nodeId: contactsNode.id }).canPurge).toBe(
    "false",
  );
  expect(
    openContainerContextMenu({
      nodeId: trashChildNode.id,
      nodes: [
        rootNode,
        contactsNode,
        trashNode,
        { ...trashChildNode, effectiveAccessLevel: "write" },
        userFolderNode,
      ],
    }).canPurge,
  ).toBe("false");
});

test("container move-to-trash gate offers Move to Trash only for a normal folder outside trash", () => {
  const expectations: ReadonlyArray<[string, string]> = [
    [userFolderNode.id, "true"],
    [trashChildNode.id, "false"],
    [trashNode.id, "false"],
    [contactsNode.id, "false"],
    [rootNode.id, "false"],
    [sharedForWriting.id, "false"],
  ];

  for (const [nodeId, can] of expectations) {
    expect(openContainerContextMenu({ nodeId }).canMoveToTrash).toBe(can);
  }
});

test("folder move to Trash requires a writable destination", () => {
  expect(
    openContainerContextMenu({
      nodeId: userFolderNode.id,
      nodes: [
        rootNode,
        userFolderNode,
        { ...trashNode, effectiveAccessLevel: "read" },
      ],
    }).canMoveToTrash,
  ).toBe("false");
});

test("move-to-trash gate hides for a folder under a DUPLICATE Trash node the resolved id misses", () => {
  // A device-first local-only Trash and its synced twin can briefly coexist for
  // the same org+slot. The folder is moved under the synced twin (trashB), but
  // the resolved trashContainerId (from the raw node list) can point at the
  // other twin (trashA). An id-based under-trash walk from the folder never
  // reaches trashA, so it used to wrongly re-offer "Move to Trash" and hide
  // "Delete Forever"; the slot-based classifier recognizes trashB as Trash.
  const trashA: ContainerNode = {
    ...rootNode,
    id: "trash-a",
    name: "Trash",
    parentId: rootNode.id,
    systemSlot: "trash-slot",
  };
  const trashB: ContainerNode = { ...trashA, id: "trash-b" };
  const trashedFolder: ContainerNode = {
    ...rootNode,
    id: "dup-trashed-folder",
    name: "Trashed Under Twin",
    parentId: trashB.id,
  };

  expect(
    openContainerContextMenu({
      nodeId: trashedFolder.id,
      nodes: [rootNode, trashA, trashB, trashedFolder],
      trashContainerId: trashA.id,
    }),
  ).toMatchObject({ canMoveToTrash: "false", canPurge: "true" });
});

test("move-to-trash gate hides for a folder under a foreign org's shared Trash", () => {
  const foreignRulesContext = createExplorerContainerRulesContext({
    contactsContainerId: null,
    contactsSystemSlot: null,
    currentOrganizationId: "org-1",
    selfContactIdentity,
    trashSystemSlot: "trash-slot",
  });
  const foreignRoot: ContainerNode = {
    ...rootNode,
    id: "foreign-root",
    name: "/",
    organizationId: "org-2",
    parentId: null,
  };
  const foreignTrash: ContainerNode = {
    ...foreignRoot,
    id: "foreign-trash",
    name: "Trash",
    parentId: foreignRoot.id,
    systemSlot: deriveOrganizationTrashSystemSlot("org-2"),
  };
  const foreignFolder: ContainerNode = {
    ...foreignRoot,
    id: "foreign-folder",
    name: "Peer Folder",
    parentId: foreignTrash.id,
  };

  expect(
    openContainerContextMenu({
      nodeId: foreignFolder.id,
      nodes: [rootNode, trashNode, foreignRoot, foreignTrash, foreignFolder],
      rulesContext: foreignRulesContext,
      trashContainerId: trashNode.id,
    }),
  ).toMatchObject({ canMoveToTrash: "false", canPurge: "true" });
});

function openItemContextMenu(row: ContainerItemRow) {
  const navigations: Array<string | null> = [];
  const openedTargets: Array<ExplorerContextMenuState["id"]> = [];
  const view = render(
    <ItemContextMenuHarness
      navigations={navigations}
      openedTargets={openedTargets}
      row={row}
    />,
  );
  try {
    fireEvent.click(view.getByRole("button", { name: "open" }));
    return { navigations, openedTargets };
  } finally {
    cleanup();
  }
}

test("right-clicking a detail-pane row opens its menu without navigating", () => {
  for (const row of [folderRow, documentRow]) {
    const { navigations, openedTargets } = openItemContextMenu(row);

    // The menu opens for the right-clicked row, but no selection/navigation
    // side effect fires (a left-click is what navigates, not a right-click).
    expect(navigations).toEqual([]);
    expect(openedTargets).toEqual([
      row.itemKind === "container"
        ? { kind: "container", containerId: row.id }
        : {
            kind: "document",
            containerId: row.containerId ?? "",
            localId: row.localId,
          },
    ]);
  }
});

test("an orphan recovery row opens the Recovery document context menu", () => {
  const { navigations, openedTargets } = openItemContextMenu({
    ...documentRow,
    containerId: null,
  });

  expect(navigations).toEqual([]);
  expect(openedTargets).toEqual([
    {
      containerId: EXPLORER_ORPHANED_DOCUMENTS_ID,
      kind: "document",
      localId: documentRow.localId,
    },
  ]);
});
