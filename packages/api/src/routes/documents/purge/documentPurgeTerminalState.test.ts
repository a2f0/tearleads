import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { accessEvents } from "@tearleads/api-shared/schema";
import {
  isDocumentPurgeProofResponse,
  isDocumentPurgeResponse,
} from "@tearleads/validators/response";
import { and, eq } from "drizzle-orm";
import { postDocumentPurge } from "../../../../test/helpers/documents/documentPurge";
import {
  countDocumentRows,
  countTombstones,
} from "../../../../test/helpers/documents/documentPurgeFootprint";
import { getAuthedRoute } from "../../../../test/helpers/documents/routeFixtures";
import { registeredRootDocument } from "../../../../test/helpers/keyingWriterProjectionKit";
import { createFailingRuntime } from "../../../../test/helpers/serviceRuntime";
import { createRouteApp } from "../../../routeApp";

test("document purge succeeds when event publication fails", async () => {
  const publishedEvents: Array<Record<string, unknown>> = [];
  const app = createRouteApp({
    runtime: createFailingRuntime((event) => publishedEvents.push(event)),
  });
  const { created, owner, root } = await registeredRootDocument();

  const before = await countDocumentRows(created.id);
  expect(before.documents).toBe(1);
  expect(before.currentDocumentLinks).toBe(1);
  expect(before.accessManifests).toBeGreaterThan(0);
  expect(before.accessEvents).toBeGreaterThan(0);
  expect(before.documentContentKeyEpochs).toBeGreaterThan(0);
  expect(before.documentContentKeyTargets).toBeGreaterThan(0);
  expect(before.accessManifestDocumentLinkProjection).toBeGreaterThan(0);

  const response = await postDocumentPurge({
    app,
    documentId: created.id,
    documentManifestHash: created.manifestHash,
    owner,
    root,
    token: owner.token,
  });

  expect(response.status).toBe(200);
  const purged = await response.json();
  expect(isDocumentPurgeResponse(purged)).toBe(true);
  expect(purged.documentId).toBe(created.id);
  expect(typeof purged.purgedAt).toBe("string");
  expect(new Date(purged.purgedAt).toISOString()).toBe(purged.purgedAt);
  expect(purged.reclaimedBlobStorageKeys).toEqual([]);
  expect(publishedEvents).toHaveLength(1);

  const proofResponse = await getAuthedRoute(
    owner.token,
    `/documents/${created.id}/purge`,
    app,
  );
  expect(proofResponse.status).toBe(200);
  const proof = await proofResponse.json();
  expect(isDocumentPurgeProofResponse(proof)).toBe(true);
  expect(proof).toMatchObject({
    documentId: created.id,
    documentManifest: {
      manifestHash: created.manifestHash,
    },
    purgeEvent: purged.purgeEvent,
  });
  // The retained purge event keeps its signed dependency citation.
  expect(
    await db
      .select({
        dependencyManifestHashes: accessEvents.dependencyManifestHashes,
      })
      .from(accessEvents)
      .where(eq(accessEvents.eventHash, purged.purgeEvent.eventHash)),
  ).toEqual([{ dependencyManifestHashes: [root.bundle.manifestHash] }]);

  const after = await countDocumentRows(created.id);
  expect(after).toEqual({
    accessEvents: 2,
    accessManifestDocumentLinkProjection: 1,
    accessManifestHeads: 0,
    accessManifests: 1,
    currentDocumentLinks: 0,
    documentContentKeyEpochs: 0,
    documentContentKeyTargets: 0,
    documentContentWriteHeaders: 0,
    documentUpdates: 0,
    documents: 0,
  });

  expect(
    await countTombstones({
      containerId: root.kekState.containerId,
      documentId: created.id,
    }),
  ).toBe(1);
});

test("purge proof retrieval rejects a database-tampered terminal event", async () => {
  const { created, owner, root } = await registeredRootDocument();
  const purgeResponse = await postDocumentPurge({
    documentId: created.id,
    documentManifestHash: created.manifestHash,
    owner,
    root,
    token: owner.token,
  });
  expect(purgeResponse.status).toBe(200);

  await db
    .update(accessEvents)
    .set({
      body: {
        containerId: root.kekState.containerId,
        containerManifestHash: root.bundle.manifestHash,
        documentManifestHash: "f".repeat(64),
        eventType: "document.purge",
      },
    })
    .where(
      and(
        eq(accessEvents.eventType, "document.purge"),
        eq(accessEvents.objectId, created.id),
      ),
    );

  const proofResponse = await getAuthedRoute(
    owner.token,
    `/documents/${created.id}/purge`,
  );
  expect(proofResponse.status).not.toBe(200);
  expect(await proofResponse.json()).toEqual({
    error: "access event body hash does not match body",
  });
});
