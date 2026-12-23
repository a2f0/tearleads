import { expect, test } from "bun:test";
import type { EngineClient, EngineSliceView } from "@tearleads/client-sdk";
import { createEngineDocumentQueries } from "@tearleads/client-sdk/engine-workflows";
import {
  createTestTearleads,
  openEngineClientForTest,
} from "../../../../test/helpers/engineIntegrationHarness";
import { withQueuedSyncStates } from "./favoriteSyncState";
import { projectFavoritesEngineSlice } from "./projectFavoritesEngineSlice";

const ORGANIZATION_ID = "org";
const ROOT_ID = "root";
const LISTED_HERE_AT = "2026-12-22T09:00:00.000Z";
const CREATED_AT = "2025-03-04T05:06:07.000Z";
const CHANGED_AT = "2025-04-05T06:07:08.000Z";

async function withEngine(
  run: (client: EngineClient) => Promise<void>,
): Promise<void> {
  const client = await openEngineClientForTest({ allowLocalSeeding: true });
  try {
    await client.dispatch({
      method: "upsertContainer",
      params: {
        displayName: "Root",
        effectiveAccessLevel: "admin",
        id: ROOT_ID,
        localCreatedAt: LISTED_HERE_AT,
        organizationId: ORGANIZATION_ID,
      },
    });
    await run(client);
  } finally {
    await client.close();
  }
}

/** The favorites as the page projects them from the engine's own answer. */
async function readFavorites(
  client: EngineClient,
  containerIds: ReadonlyArray<string>,
  documentLocalIds: ReadonlyArray<string>,
) {
  const response = await client.dispatch({
    method: "getSliceSnapshot",
    params: { containerIds, documentLocalIds },
    slice: "favorites",
  });
  if (response.kind !== "sliceSnapshot") {
    throw new Error(`Unexpected response ${response.kind}`);
  }
  const projected = projectFavoritesEngineSlice({
    ...response.snapshot,
    error: null,
    status: "ready",
  } as EngineSliceView<"favorites">);
  if (!projected) throw new Error("Expected a projection");
  return projected;
}

test("a folder has the server's times, and local ones only until the server has it", async () => {
  await withEngine(async (client) => {
    await client.dispatch({
      method: "upsertContainer",
      params: {
        displayName: "Synced",
        effectiveAccessLevel: "admin",
        id: "synced",
        localCreatedAt: LISTED_HERE_AT,
        metadataDocumentId: "synced-metadata",
        organizationId: ORGANIZATION_ID,
        parentId: ROOT_ID,
        serverCreatedAt: CREATED_AT,
        serverUpdatedAt: CHANGED_AT,
      },
    });
    const { nodesById } = await readFavorites(client, [ROOT_ID, "synced"], []);
    expect(nodesById.get("synced")).toMatchObject({
      createdAt: CREATED_AT,
      syncState: { status: "synced" },
      updatedAt: CHANGED_AT,
    });
    expect(nodesById.get(ROOT_ID)).toMatchObject({
      createdAt: LISTED_HERE_AT,
      syncState: { status: "local-only" },
    });
  });
});

test("refused folders are blocked, and each note has the state of its own page", async () => {
  await withEngine(async (client) => {
    const seeded = await client.dispatch({
      method: "seedLocalSyncRefusals",
      params: {
        organizationId: ORGANIZATION_ID,
        rootId: ROOT_ID,
        signingPrivateKeyBase64: Buffer.alloc(32, 7).toString("base64"),
      },
    });
    if (seeded.kind !== "localSyncRefusalsSeeded") {
      throw new Error(`Unexpected response ${seeded.kind}`);
    }
    const folderIds = Object.values(seeded.result.blockedContainerCreateIds);
    const noteIds = Object.values(seeded.result.documentLocalIds);
    const { documentsByLocalId, nodesById } = await readFavorites(
      client,
      folderIds,
      noteIds,
    );
    expect(folderIds.map((id) => nodesById.get(id)?.syncState.status)).toEqual(
      folderIds.map(() => "blocked"),
    );

    const tearleads = await createTestTearleads();
    const queries = createEngineDocumentQueries(
      client,
      tearleads.containerContents.documentQueries(),
    );
    const rows = withQueuedSyncStates(
      documentsByLocalId,
      await queries.listPendingWrites(),
    );
    const shown = noteIds.map((id) => {
      const state = rows.get(id)?.syncState;
      return [id, state?.status, state?.refusalCode, state?.lastError];
    });
    const own = await Promise.all(
      noteIds.map(async (id) => {
        const state = await queries.loadDocumentSyncState(id);
        if (!state) throw new Error(`No sync state for ${id}`);
        return [id, state.status, state.refusalCode, state.lastError];
      }),
    );
    expect(shown).toEqual(own);
    // The server has this note, so without the queue it would pass for synced.
    const moved = rows.get(seeded.result.documentLocalIds.moveAccessDenied);
    expect(moved?.documentId).toBeString();
    expect(moved?.syncState).toMatchObject({
      refusalCode: "move_access_denied",
      status: "blocked",
    });
  });
});
