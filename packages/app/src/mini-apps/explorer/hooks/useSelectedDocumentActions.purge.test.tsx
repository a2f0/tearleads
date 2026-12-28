import { afterEach, expect, test } from "bun:test";
import { deriveOrganizationTrashSystemSlot } from "@tearleads/crypto";
import { act, cleanup } from "@testing-library/react";
import {
  createExplorerContainerNode,
  createExplorerDocumentSummary,
  createExplorerRulesContextFixture,
  renderSelectedDocumentActionsHarness,
} from "../../../../test/helpers/explorer-hooks/documentActionTestFixtures";

afterEach(() => cleanup());

test("purge action binds menu folder and Trash root into PurgeDocumentInput", async () => {
  const trashId = "trash-container";
  const subId = "trash-subfolder";
  const trashSlot = deriveOrganizationTrashSystemSlot("org-1");
  const { rulesContext } = await createExplorerRulesContextFixture({
    currentOrganizationId: null,
    trashSystemSlot: trashSlot,
  });
  const note = createExplorerDocumentSummary({
    containerId: subId,
    documentKind: "note",
    id: "local-trashed-1",
  });
  const { purges, view } = renderSelectedDocumentActionsHarness({
    documentSummaries: [note],
    loadDocumentSummary: async (id, source) =>
      id === note.id && source === subId ? note : null,
    nodes: [
      createExplorerContainerNode("root-container", {
        name: "/",
        parentId: null,
      }),
      createExplorerContainerNode(trashId, { systemSlot: trashSlot }),
      createExplorerContainerNode(subId, {
        effectiveAccessLevel: "admin",
        parentId: trashId,
      }),
    ],
    rulesContext,
  });

  await act(() => view.result.current.purgeDocument(note.id, subId, trashId));

  expect(purges).toEqual([
    { expectedContainerId: subId, expectedTrashId: trashId, note },
  ]);
});
