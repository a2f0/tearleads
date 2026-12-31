import { afterEach, expect, test } from "bun:test";
import type { ContainerNode } from "@tearleads/client-sdk";
import { createEngineDocumentQueries } from "@tearleads/client-sdk/engine-workflows";
import { cleanup, render } from "@testing-library/react";
import { upsertEngineTestContainer } from "../../../../../test/helpers/engine/rustEngineStoreTestHarness";
import {
  createTestTearleads,
  openEngineClientForTest,
} from "../../../../../test/helpers/engineIntegrationHarness";
import { ExplorerRecoveryFolders } from "./ExplorerRecoveryFolders";

afterEach(cleanup);

const ORGANIZATION_ID = "org";
const ROOT_ID = "root";
const DESTINATION_ID = "destination";
/** More than the engine lists unless asked for more. */
const MOVES = 201;

test("the real engine lists every folder whose move waits", async () => {
  const client = await openEngineClientForTest();
  const tearleads = await createTestTearleads();
  try {
    await client.dispatch({
      method: "upsertContainer",
      params: {
        displayName: "Root",
        effectiveAccessLevel: "admin",
        id: ROOT_ID,
        organizationId: ORGANIZATION_ID,
      },
    });
    const addFolder = (id: string) =>
      upsertEngineTestContainer(client, {
        displayName: id,
        id,
        metadataDocumentId: `metadata-${id}`,
        organizationId: ORGANIZATION_ID,
        parentId: ROOT_ID,
        serverCreatedAt: "2026-01-01T00:00:00.000Z",
      });
    await addFolder(DESTINATION_ID);
    const moved: ContainerNode[] = [];
    for (let index = 0; index < MOVES; index += 1) {
      const id = `moved-${index}`;
      await addFolder(id);
      await client.dispatch({
        containerId: id,
        method: "moveContainer",
        targetParentId: DESTINATION_ID,
      });
      moved.push({
        id,
        kind: "container",
        metadataDocumentId: `metadata-${id}`,
        name: id,
        organizationId: ORGANIZATION_ID,
        parentId: DESTINATION_ID,
        syncState: {
          category: null,
          lastError: null,
          pendingAttachmentBytes: 0,
          pendingAttachmentCount: 0,
          pendingUpdateCount: 0,
          refusalCode: null,
          status: "synced",
        },
      });
    }
    const documentQueries = createEngineDocumentQueries(
      client,
      tearleads.containerContents.documentQueries(),
    );

    // The destination is gone from this device's tree, so only the waiting
    // move tells the view that these folders need recovery.
    const view = render(
      <ExplorerRecoveryFolders
        containerNodes={moved}
        currentOrganizationId={ORGANIZATION_ID}
        documentListRevision={0}
        documentQueries={documentQueries}
        onContainerContextMenu={() => {}}
        onRecoveryChanged={() => {}}
        setSelectedId={() => {}}
      />,
    );

    const section = await view.findByLabelText("Retained folders");
    expect(
      section.querySelector(".mini-app-status--error")?.textContent,
    ).toBeUndefined();
    expect(view.getAllByText("Pending folder move")).toHaveLength(MOVES);
    const summary = await documentQueries.getRecoverySummary({
      currentOrganizationId: ORGANIZATION_ID,
    });
    expect(summary.pendingFolderMoveCount).toBe(MOVES);
  } finally {
    cleanup();
    tearleads.dispose();
    await client.close();
  }
});
