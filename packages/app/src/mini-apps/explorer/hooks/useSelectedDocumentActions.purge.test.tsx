import { afterEach, expect, test } from "bun:test";
import type { ContainerNode } from "@tearleads/client-sdk";
import { deriveOrganizationTrashSystemSlot } from "@tearleads/crypto";
import { act, cleanup } from "@testing-library/react";
import {
  createExplorerContainerNode,
  createExplorerDocumentSummary,
  createExplorerRulesContextFixture,
  renderSelectedDocumentActionsHarness,
} from "../../../../test/helpers/explorer-hooks/documentActionTestFixtures";

afterEach(() => cleanup());

const TRASH_SLOT = deriveOrganizationTrashSystemSlot("org-1");
const TRASH_CONTAINER_ID = "trash-container";
const TRASH_SUBFOLDER_ID = "trash-subfolder";

const { rulesContext } = await createExplorerRulesContextFixture({
  contactsContainerId: "contacts-container",
  contactsSystemSlot: "contacts-slot",
  currentOrganizationId: null,
  trashSystemSlot: TRASH_SLOT,
});

const nodes: ReadonlyArray<ContainerNode> = [
  createExplorerContainerNode("root-container", { name: "/", parentId: null }),
  createExplorerContainerNode(TRASH_CONTAINER_ID, { systemSlot: TRASH_SLOT }),
  createExplorerContainerNode(TRASH_SUBFOLDER_ID, {
    effectiveAccessLevel: "admin",
    parentId: TRASH_CONTAINER_ID,
  }),
];

test("purge action binds menu folder and Trash root into PurgeDocumentInput", async () => {
  const trashedNote = createExplorerDocumentSummary({
    containerId: TRASH_SUBFOLDER_ID,
    documentId: "remote-trashed-1",
    documentKind: "note",
    id: "local-trashed-1",
    title: "Trashed note",
    updatedAt: "2026-12-28T00:00:00.000Z",
  });
  const { purges, view } = renderSelectedDocumentActionsHarness({
    documentSummaries: [trashedNote],
    loadDocumentSummary: async (id, source) =>
      id === trashedNote.id && source === TRASH_SUBFOLDER_ID
        ? trashedNote
        : null,
    nodes,
    rulesContext,
  });

  await act(async () => {
    await view.result.current.purgeDocument(
      trashedNote.id,
      TRASH_SUBFOLDER_ID,
      TRASH_CONTAINER_ID,
    );
  });

  expect(purges).toEqual([
    {
      expectedContainerId: TRASH_SUBFOLDER_ID,
      expectedTrashId: TRASH_CONTAINER_ID,
      note: trashedNote,
    },
  ]);
});
