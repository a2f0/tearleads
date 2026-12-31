import { expect, type Mock } from "bun:test";
import type { EngineClient } from "@tearleads/client-sdk";
import { act } from "@testing-library/react";

type EngineMethod = Parameters<EngineClient["dispatch"]>[0]["method"];

/** What an open Explorer asks of the engine, none of which sends a request. */
const LOCAL_READS: ReadonlySet<EngineMethod> = new Set<EngineMethod>([
  "digestDocumentFolders",
  "digestDocuments",
  "getOrganizationRoot",
  "listAllDocuments",
  "listBlobsNeedingThumbnails",
  "listContactIdentityCandidates",
  "listContainers",
  "listItemWindow",
  "listLocalIntents",
  "listLocalOrganizations",
  "listLocalSyncNotices",
  "listOrgSyncPauses",
  "listPendingWrites",
  "listRecoveryFolders",
  "listSecurityIncidents",
  "loadDocumentSummary",
  "loadDocumentSyncState",
  "readDocument",
]);

/**
 * Stores a folder as sync stores one that a peer created: it has a metadata
 * document on the server, without which the app would not ask to sync it.
 */
export async function storePeerFolder(
  client: EngineClient,
  folder: {
    readonly displayName: string;
    readonly organizationId: string;
    readonly parentId: string;
  },
): Promise<void> {
  const now = new Date().toISOString();
  await client.dispatch({
    method: "upsertContainer",
    params: {
      ...folder,
      id: crypto.randomUUID(),
      localUpdatedAt: now,
      metadataDocumentId: crypto.randomUUID(),
      serverUpdatedAt: now,
    },
  });
}

/**
 * Checks that the app answered changes beneath it with local reads alone: of
 * the commands `dispatch` saw, the rest are the test's `own`. A request that a
 * view causes is in no budget of the simulator, which runs the engine alone.
 */
export async function expectOnlyLocalReads(
  dispatch: Mock<EngineClient["dispatch"]>,
  own: readonly EngineMethod[],
): Promise<void> {
  // Long enough for a request that a view puts off.
  await act(() => new Promise((resolve) => setTimeout(resolve, 500)));
  const methods = dispatch.mock.calls.map(([command]) => command.method);
  expect(methods).toContain("listItemWindow");
  expect(methods.filter((method) => !LOCAL_READS.has(method))).toEqual([
    ...own,
  ]);
}
