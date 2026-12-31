import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  accessManifestDocumentLinkProjection,
  containerDocumentSyncTombstones,
  documents,
} from "@tearleads/api-shared/schema";
import { toFingerprint } from "@tearleads/crypto";
import { createTestUser } from "@tearleads/test-utils";
import type { SyncWatermark } from "@tearleads/validators/response";
import { eq, inArray } from "drizzle-orm";
import { readContainerDocumentLaneResults } from "../../../../test/helpers/containers/containerDocumentLaneQuery";
import { createCurrentDocumentProjection } from "../../../../test/helpers/currentProtocolProjection";
import {
  discoveryTimestampValue,
  fixtureDiscoveryOrder,
} from "../../../../test/helpers/discoveryTimestamp";
import {
  expectWatermarksExhaustChanges,
  mixedDiscoveryChanges,
} from "../../../../test/helpers/discoveryWatermarkProperties";
import { observeDatabaseSelects } from "../../../../test/helpers/observeDatabaseQueries";
import { registerAndAuthenticateWithOrganization } from "../../../../test/helpers/registerUser";
import { createRouteApp, routeApp } from "../../../routeApp";
import { getDefaultApiServiceRuntime } from "../../../services/runtime";

const CHANGES = mixedDiscoveryChanges("00000000");

async function requestPage(input: {
  readonly app?: typeof routeApp;
  readonly containerId: string;
  readonly limit: number;
  readonly token: string;
  readonly watermark: SyncWatermark | null;
}) {
  const response = await (input.app ?? routeApp).request(
    "/containers/documents/query",
    {
      body: JSON.stringify({
        lanes: [
          {
            containerId: input.containerId,
            laneId: "lane-0",
            limit: input.limit,
            watermark: input.watermark,
          },
        ],
      }),
      headers: {
        Authorization: `Bearer ${input.token}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    },
  );

  const [result] = await readContainerDocumentLaneResults(response);
  if (!result || !("page" in result)) throw new Error("Expected a listed lane");
  return result.page;
}

test("document discovery watermarks exhaust every mixed change exactly once", async () => {
  const owner = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(owner);

  const createdByFingerprint = await toFingerprint(
    owner.signing.signingPublicKey,
  );
  for (const change of CHANGES.toReversed()) {
    if (change.kind === "tombstone") continue;
    await createCurrentDocumentProjection({
      containerIds: [owner.rootContainerId],
      createdByFingerprint,
      documentId: change.id,
      organizationId,
    });
    await db
      .update(documents)
      .set({ updatedAt: discoveryTimestampValue(change.updatedAt) })
      .where(eq(documents.id, change.id));
  }
  await db.insert(containerDocumentSyncTombstones).values(
    CHANGES.toReversed()
      .filter((change) => change.kind === "tombstone")
      .map((change) => ({
        containerId: owner.rootContainerId,
        documentId: change.id,
        updatedAt: discoveryTimestampValue(change.updatedAt),
      })),
  );
  const ids = CHANGES.map((change) => change.id);
  await db
    .update(documents)
    .set({ discoveryOrder: fixtureDiscoveryOrder(documents.updatedAt) })
    .where(inArray(documents.id, ids));
  await db
    .update(containerDocumentSyncTombstones)
    .set({
      discoveryOrder: fixtureDiscoveryOrder(
        containerDocumentSyncTombstones.updatedAt,
      ),
    })
    .where(inArray(containerDocumentSyncTombstones.documentId, ids));

  // The first page contains only a tombstone. Its live lookahead must not
  // expand linked-container paths that will not be returned to this caller.
  const observed = observeDatabaseSelects(db);
  const app = createRouteApp({
    runtime: { ...getDefaultApiServiceRuntime(), db: observed.database },
  });
  const countLinkExpansions = () =>
    observed.selections.filter(
      (fields) =>
        typeof fields === "object" &&
        fields !== null &&
        Object.keys(fields).length === 2 &&
        Object.values(fields).includes(
          accessManifestDocumentLinkProjection.containerId,
        ) &&
        Object.values(fields).includes(
          accessManifestDocumentLinkProjection.manifestHash,
        ),
    ).length;
  const first = await requestPage({
    app,
    containerId: owner.rootContainerId,
    limit: 1,
    token: owner.token,
    watermark: null,
  });
  expect(first.items).toHaveLength(0);
  expect(first.hasMore).toBe(true);
  expect(observed.selections.length).toBeGreaterThan(0);
  expect(first.tombstones).toHaveLength(1);
  expect(countLinkExpansions()).toBe(0);

  observed.selections.length = 0;
  const next = await requestPage({
    app,
    containerId: owner.rootContainerId,
    limit: 1,
    token: owner.token,
    watermark: first.nextWatermark,
  });
  expect(next.items).toHaveLength(1);
  expect(countLinkExpansions()).toBe(1);
  const item = next.items[0];
  if (!item) throw new Error("Expected the live item after the tombstone");
  const [nativeRow] = await db
    .select({ updatedAt: documents.updatedAt })
    .from(documents)
    .where(eq(documents.id, item.id));
  if (!nativeRow) throw new Error("Expected the stored live document");
  expect(item.updatedAt).toBe(nativeRow.updatedAt.toISOString());

  await expectWatermarksExhaustChanges({
    changes: CHANGES,
    requestPage: async (limit, watermark) => {
      const page = await requestPage({
        containerId: owner.rootContainerId,
        limit,
        token: owner.token,
        watermark,
      });
      return {
        changes: [
          ...page.items,
          ...page.tombstones.map((tombstone) => ({
            id: tombstone.documentId,
            updatedAt: tombstone.updatedAt,
          })),
        ],
        hasMore: page.hasMore,
        nextWatermark: page.nextWatermark,
      };
    },
  });
});
