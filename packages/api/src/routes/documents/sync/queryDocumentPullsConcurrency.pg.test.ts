import { expect, test } from "bun:test";
import { db, getDefaultApiDatabaseKind } from "@tearleads/api-shared/postgres";
import { accessManifestHeads } from "@tearleads/api-shared/schema";
import type { QueryDocumentPullsResponse } from "@tearleads/validators/response";
import { and, eq } from "drizzle-orm";
import {
  DOCUMENT_CONCURRENCY_TIMEOUT_MS,
  lockCurrentDocumentWriteFrontier,
  runBlockedBehindPostgresLock,
} from "../../../../test/helpers/documents/concurrencyFixtures";
import { postDocumentPullBatch } from "../../../../test/helpers/documents/pullQueryFixtures";
import { postDocumentRoute } from "../../../../test/helpers/documents/routeFixtures";
import { createSignedDocumentSyncRequest } from "../../../../test/helpers/documentUpdateRequests";
import {
  createDocument,
  registeredRoot,
} from "../../../../test/helpers/keyingWriterProjectionKit";

const databaseKind = getDefaultApiDatabaseKind();

test.skipIf(databaseKind !== "postgres")(
  "POST /documents/pulls/query locks multiple documents in canonical order and waits behind an in-flight writer",
  async () => {
    const { owner, root } = await registeredRoot();
    const docA = await createDocument({ owner, root });
    const docB = await createDocument({ owner, root });

    const resp = await runBlockedBehindPostgresLock({
      acquire: async (tx) => {
        await lockCurrentDocumentWriteFrontier({ documentId: docA.id, tx });
      },
      run: () => postDocumentPullBatch(owner.token, [docB, docA]),
    });
    expect(resp.status).toBe(200);
    const body = (await resp.json()) as QueryDocumentPullsResponse;
    expect(body.results.map((r) => r.documentId)).toEqual([docB.id, docA.id]);

    // Concurrent reverse-ordered batch pulls racing with writes never deadlock.
    const signedA = await createSignedDocumentSyncRequest({
      created: docA,
      owner,
      root,
    });
    const signedB = await createSignedDocumentSyncRequest({
      created: docB,
      owner,
      root,
    });
    const [rForward, rReverse, wA, wB] = await Promise.all([
      postDocumentPullBatch(owner.token, [docA, docB]),
      postDocumentPullBatch(owner.token, [docB, docA]),
      postDocumentRoute(owner.token, docA.id, "sync", signedA.request),
      postDocumentRoute(owner.token, docB.id, "sync", signedB.request),
    ]);
    expect([rForward.status, rReverse.status, wA.status, wB.status]).toEqual([
      200, 200, 200, 200,
    ]);
  },
  DOCUMENT_CONCURRENCY_TIMEOUT_MS,
);

test.skipIf(databaseKind !== "postgres")(
  "a head that moves while the batch waits for its lock is read again, and only that document is refused",
  async () => {
    const { owner, root } = await registeredRoot();
    const moved = await createDocument({ owner, root });
    const steady = await createDocument({ owner, root });
    const movedHead = and(
      eq(accessManifestHeads.objectKind, "document"),
      eq(accessManifestHeads.objectId, moved.id),
    );
    // An uncommitted head change: the batch reads the old head and its links
    // before the lock, then waits for this row.
    try {
      const resp = await runBlockedBehindPostgresLock({
        acquire: async (tx) => {
          await tx
            .update(accessManifestHeads)
            .set({ manifestHash: `moved-${crypto.randomUUID()}` })
            .where(movedHead);
        },
        run: () => postDocumentPullBatch(owner.token, [moved, steady]),
      });
      expect(resp.status).toBe(200);
      const body = (await resp.json()) as QueryDocumentPullsResponse;
      // The locked head is not the one read before the lock, so its links are
      // read again: the moved head has none, and the pull is not served from
      // the links of the head it replaced.
      expect(body.results).toEqual([
        {
          documentId: moved.id,
          failure: {
            body: expect.objectContaining({
              error: "Document link-set manifest has no linked containers",
            }),
            status: 409,
          },
        },
        expect.objectContaining({
          documentId: steady.id,
          sync: expect.objectContaining({ documentId: steady.id }),
        }),
      ]);
    } finally {
      await db
        .update(accessManifestHeads)
        .set({ manifestHash: moved.manifestHash })
        .where(movedHead);
    }
  },
  DOCUMENT_CONCURRENCY_TIMEOUT_MS,
);
