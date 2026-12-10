import { expect, test } from "bun:test";
import { db, getDefaultApiDatabaseKind } from "@tearleads/api-shared/postgres";
import { accessManifestHeads } from "@tearleads/api-shared/schema";
import { createTestUser } from "@tearleads/test-utils";
import type { QueryDocumentPullsResponse } from "@tearleads/validators/response";
import { and, eq } from "drizzle-orm";
import { authenticate } from "../../../test/helpers/authenticate";
import { createSignedDocumentSyncRequest } from "../../../test/helpers/documentUpdateRequests";
import {
  bootstrapRoot,
  createDocument,
} from "../../../test/helpers/keyingWriterProjectionKit";
import {
  holdPostgresLock,
  waitForPostgresLockWait,
} from "../../../test/helpers/postgresConcurrency";
import { registerUser } from "../../../test/helpers/registerUser";
import { resolveCurrentDocumentKekTargets } from "../../access/read/documentKekTargets";
import { routeApp } from "../../routeApp";
import { lockSyncDocumentWriteFrontier } from "../../workflows/documents/mutations/syncWriteFrontier";

const databaseKind = getDefaultApiDatabaseKind();

function postPullBatch(
  token: string,
  items: ReadonlyArray<{
    readonly contentKeyEpoch: number;
    readonly documentId: string;
    readonly expectedLinkSetManifestHash: string;
    readonly expectedTargetHash: string;
  }>,
) {
  return routeApp.request("/documents/pulls/query", {
    body: JSON.stringify({
      items: items.map((item) => ({
        ...item,
        localVersionVector: null,
        supportsPullPagination: true,
      })),
    }),
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    method: "POST",
  });
}

test.skipIf(databaseKind !== "postgres")(
  "POST /documents/pulls/query locks multiple documents in canonical order and waits behind an in-flight writer",
  async () => {
    const owner = createTestUser();
    await registerUser(owner);
    await authenticate(owner);
    const root = await bootstrapRoot(owner);
    const docA = await createDocument({ owner, root });
    const docB = await createDocument({ owner, root });

    const holder = await holdPostgresLock(async (tx) => {
      const currentTargets = await resolveCurrentDocumentKekTargets(
        docA.id,
        tx,
      );
      await lockSyncDocumentWriteFrontier({
        authorizingContainerIds: [],
        documentId: docA.id,
        frontier: {
          linkSetManifestHash: currentTargets.linkSetManifestHash,
          linkedContainerIds: currentTargets.targets.map(
            (target) => target.containerId,
          ),
        },
        tx,
      });
    });

    const batchPromise = postPullBatch(owner.token, [
      {
        contentKeyEpoch: docB.contentKeyEpoch,
        documentId: docB.id,
        expectedLinkSetManifestHash: docB.manifestHash,
        expectedTargetHash: docB.targetHash,
      },
      {
        contentKeyEpoch: docA.contentKeyEpoch,
        documentId: docA.id,
        expectedLinkSetManifestHash: docA.manifestHash,
        expectedTargetHash: docA.targetHash,
      },
    ]);
    try {
      await waitForPostgresLockWait({
        blockerPid: holder.backendPid,
        queryFragment: "access_manifest_heads",
      });
    } finally {
      await holder.release();
    }
    const resp = await batchPromise;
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
      postPullBatch(owner.token, [
        {
          contentKeyEpoch: docA.contentKeyEpoch,
          documentId: docA.id,
          expectedLinkSetManifestHash: docA.manifestHash,
          expectedTargetHash: docA.targetHash,
        },
        {
          contentKeyEpoch: docB.contentKeyEpoch,
          documentId: docB.id,
          expectedLinkSetManifestHash: docB.manifestHash,
          expectedTargetHash: docB.targetHash,
        },
      ]),
      postPullBatch(owner.token, [
        {
          contentKeyEpoch: docB.contentKeyEpoch,
          documentId: docB.id,
          expectedLinkSetManifestHash: docB.manifestHash,
          expectedTargetHash: docB.targetHash,
        },
        {
          contentKeyEpoch: docA.contentKeyEpoch,
          documentId: docA.id,
          expectedLinkSetManifestHash: docA.manifestHash,
          expectedTargetHash: docA.targetHash,
        },
      ]),
      routeApp.request(`/documents/${docA.id}/sync`, {
        body: JSON.stringify(signedA.request),
        headers: {
          Authorization: `Bearer ${owner.token}`,
          "Content-Type": "application/json",
        },
        method: "POST",
      }),
      routeApp.request(`/documents/${docB.id}/sync`, {
        body: JSON.stringify(signedB.request),
        headers: {
          Authorization: `Bearer ${owner.token}`,
          "Content-Type": "application/json",
        },
        method: "POST",
      }),
    ]);
    expect([rForward.status, rReverse.status, wA.status, wB.status]).toEqual([
      200, 200, 200, 200,
    ]);
  },
  30_000,
);

test.skipIf(databaseKind !== "postgres")(
  "a head that moves while the batch waits for its lock is read again, and only that document is refused",
  async () => {
    const owner = createTestUser();
    await registerUser(owner);
    await authenticate(owner);
    const root = await bootstrapRoot(owner);
    const moved = await createDocument({ owner, root });
    const steady = await createDocument({ owner, root });
    const movedHead = and(
      eq(accessManifestHeads.objectKind, "document"),
      eq(accessManifestHeads.objectId, moved.id),
    );
    // An uncommitted head change: the batch reads the old head and its links
    // before the lock, then waits for this row.
    const holder = await holdPostgresLock(async (tx) => {
      await tx
        .update(accessManifestHeads)
        .set({ manifestHash: `moved-${crypto.randomUUID()}` })
        .where(movedHead);
    });
    const batchPromise = postPullBatch(
      owner.token,
      [moved, steady].map((document) => ({
        contentKeyEpoch: document.contentKeyEpoch,
        documentId: document.id,
        expectedLinkSetManifestHash: document.manifestHash,
        expectedTargetHash: document.targetHash,
      })),
    );
    try {
      await waitForPostgresLockWait({
        blockerPid: holder.backendPid,
        queryFragment: "access_manifest_heads",
      });
    } finally {
      await holder.release();
    }
    try {
      const resp = await batchPromise;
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
  30_000,
);
