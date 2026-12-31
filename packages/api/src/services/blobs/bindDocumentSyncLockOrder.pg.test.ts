import { expect, test } from "bun:test";
import { db, getDefaultApiDatabaseKind } from "@tearleads/api-shared/postgres";
import { blobs, containers, documents } from "@tearleads/api-shared/schema";
import { readKeyingCanonicalJson } from "@tearleads/crypto";
import { mergeVersionVectors } from "@tearleads/loro";
import { eq, sql } from "drizzle-orm";
import {
  type DocumentVersionFixture,
  documentWithRoot,
} from "../../../test/helpers/blobs/attachmentDocumentVersionKit";
import {
  createStagedBindWithSync,
  loadDocumentBindingsAndUpdates,
} from "../../../test/helpers/blobs/bindTestFixtures";
import {
  bindForTest,
  buildBind,
  stageBlob,
} from "../../../test/helpers/blobs/blobAttachmentKit";
import { postJson } from "../../../test/helpers/containers/containerMutationRoutes";
import { contentKeyEnvelopeFixture } from "../../../test/helpers/contentKeyEnvelope";
import { buildDocumentLinkRequest } from "../../../test/helpers/documents/documentLinkMutation";
import { createSignedDocumentSyncRequest } from "../../../test/helpers/documentUpdateRequests";
import { createChildContainer } from "../../../test/helpers/keyingWriterProjectionChild";
import { kekStateFromContainerResponse } from "../../../test/helpers/keyingWriterProjectionKit";
import {
  holdAccessManifestHeadForUpdate,
  holdPostgresLock,
  waitForPostgresLockWait,
} from "../../../test/helpers/postgresConcurrency";
import { runMarkBlobBytesMissingWorkflow } from "../../workflows/blobs/missingBlobBytes";
import { BlobMutationError } from "./blobMutations";

const isPostgres = getDefaultApiDatabaseKind() === "postgres";

/**
 * A staged bind that carries the document's first update. Its document
 * version covers `seenUpdateVersions` too, so a concurrent bind's carried
 * update does not refuse it.
 */
async function bindWithDocumentSync(
  fixture: DocumentVersionFixture,
  slotId: string,
) {
  const { blobId, request, sync, updateId } = await createStagedBindWithSync(
    fixture,
    { slotId },
  );
  return {
    blobId,
    localVersionVector: sync.request.localVersionVector,
    run: (seenUpdateVersions: readonly (string | null)[]) =>
      bindForTest({
        blobId,
        owner: fixture.owner,
        request: {
          ...request,
          documentVersionVector: mergeVersionVectors(
            seenUpdateVersions.filter((version) => version !== null),
          ),
        },
      }).then(
        () => 200,
        (error: unknown) => {
          if (error instanceof BlobMutationError) return error.status;
          throw error;
        },
      ),
    updateId,
  };
}

async function sortedStoredIds(documentId: string) {
  const stored = await loadDocumentBindingsAndUpdates(documentId);
  return {
    blobIds: [...stored.bindingBlobIds].sort(),
    updateIds: [...stored.updateIds].sort(),
  };
}

// Both binds share the document head before their blob rows. If each upgraded
// it to FOR UPDATE for its sync only after the blob rows, the second sharer
// would deadlock the first. Holding the document row parks both binds past
// their head locks, at the touch that precedes the sync write.
test.skipIf(!isPostgres)(
  "two binds carrying document syncs on one document both commit",
  async () => {
    const fixture = await documentWithRoot();
    const first = await bindWithDocumentSync(fixture, "first");
    const second = await bindWithDocumentSync(fixture, "second");
    const documentRow = await holdPostgresLock(async (tx) => {
      await tx
        .select({ id: documents.id })
        .from(documents)
        .where(eq(documents.id, fixture.document.id))
        .for("update");
    });
    let statuses: Promise<number[]> | undefined;
    try {
      const seen = [first.localVersionVector, second.localVersionVector];
      statuses = Promise.all([first.run(seen), second.run(seen)]);
      await waitForPostgresLockWait({
        blockerPid: documentRow.backendPid,
        minimumWaiters: 2,
        queryFragment: "",
      });
    } finally {
      await documentRow.release();
    }

    expect(await statuses).toEqual([200, 200]);
    expect(await sortedStoredIds(fixture.document.id)).toEqual({
      blobIds: [first.blobId, second.blobId].sort(),
      updateIds: [first.updateId, second.updateId].sort(),
    });
  },
  30_000,
);

async function linkWithBlobRewrap(fixture: DocumentVersionFixture) {
  const blobId = crypto.randomUUID();
  const { request: bound } = await buildBind({
    blobId,
    document: fixture.document,
    owner: fixture.owner,
    root: fixture.root,
    slotId: "existing",
    stagedBlob: await stageBlob(fixture.owner, blobId),
  });
  await bindForTest({ blobId, owner: fixture.owner, request: bound });
  const child = await createChildContainer({
    parent: fixture.root,
    signer: fixture.owner,
  });
  const childKek = await kekStateFromContainerResponse(child);
  const rawTarget = bound.contentKeyBundle.targets[0];
  if (!rawTarget) throw new Error("Expected the bound blob's target");
  const target = {
    ...rawTarget,
    wrappingMetadata: readKeyingCanonicalJson(
      rawTarget.wrappingMetadata,
      "test wrap",
    ),
  };
  return buildDocumentLinkRequest({
    blobRewraps: [
      {
        blobId,
        contentKeyEpoch: 1,
        targets: [
          target,
          {
            ...target,
            containerId: child.containerId,
            containerKeyEpoch: childKek.containerKeyEpoch,
            containerKeyEpochId: childKek.containerKeyEpochId,
            containerManifestHash: childKek.accessManifestHash,
            wrappedKey: contentKeyEnvelopeFixture("Blob", "race-child-wrap")
              .wrappedKey,
          },
        ],
      },
    ],
    child,
    createdDocument: fixture.document,
    owner: fixture.owner,
    root: fixture.root,
  });
}

// The bind with a document sync, a standalone sync write, and a link that
// rewraps the document's bound blob all take container heads, then the
// document head FOR UPDATE, then blob rows. Queued behind one held head they
// serialize in some order; whichever runs later may be refused as stale, but
// none may deadlock or fail with anything other than a 409.
test.skipIf(!isPostgres)(
  "a bind carrying a document sync races a sync write and a link rewrap",
  async () => {
    const fixture = await documentWithRoot();
    const link = await linkWithBlobRewrap(fixture);
    const carried = await bindWithDocumentSync(fixture, "new");
    const { request: standalone } = await createSignedDocumentSyncRequest({
      created: fixture.document,
      owner: fixture.owner,
      root: fixture.root,
    });
    const head = await holdAccessManifestHeadForUpdate({
      objectId: fixture.document.id,
      objectKind: "document",
    });
    const pending: Promise<number>[] = [];
    try {
      pending.push(carried.run([carried.localVersionVector]));
      pending.push(
        postJson({
          path: `/documents/${fixture.document.id}/sync`,
          request: standalone,
          token: fixture.owner.token,
        }).then((response) => response.status),
      );
      pending.push(
        postJson({
          path: `/documents/${fixture.document.id}/link`,
          request: link,
          token: fixture.owner.token,
        }).then((response) => response.status),
      );
      await waitForPostgresLockWait({
        blockerPid: head.backendPid,
        minimumWaiters: 3,
        queryFragment: "access_manifest_heads",
      });
    } finally {
      await head.release();
    }

    const statuses = await Promise.all(pending);
    for (const status of statuses) {
      expect([200, 409]).toContain(status);
    }
    expect(statuses).toContain(200);
    const stored = await sortedStoredIds(fixture.document.id);
    expect(stored.updateIds.includes(carried.updateId)).toBe(
      statuses[0] === 200,
    );
    expect(stored.blobIds.includes(carried.blobId)).toBe(statuses[0] === 200);
  },
  30_000,
);

// `runMarkBlobBytesMissingWorkflow` commits the single-row `blobs` mark before
// opening the document/container touch transaction so a concurrent bind/detach
// carrying `containerRekeys` (which locks `containers` before `blobs`) cannot
// deadlock with it.
test.skipIf(!isPostgres)(
  "marking missing blob bytes does not deadlock against container-then-blob lock order",
  async () => {
    const fixture = await documentWithRoot();
    const blobId = crypto.randomUUID();
    const { request } = await buildBind({
      blobId,
      document: fixture.document,
      owner: fixture.owner,
      root: fixture.root,
      slotId: "missing-race",
      stagedBlob: await stageBlob(fixture.owner, blobId),
    });
    await bindForTest({ blobId, owner: fixture.owner, request });

    const rootContainerId = fixture.root.kekState.containerId;
    let containerLocked!: () => void;
    const containerReady = new Promise<void>((resolve) => {
      containerLocked = resolve;
    });
    let blockerPid!: number;
    let markWaiting!: () => void;
    const proceedToBlobLock = new Promise<void>((resolve) => {
      markWaiting = resolve;
    });

    // Holds `containers` FOR UPDATE first, waits until the missing-blob
    // workflow blocks on `containers`, then locks `blobs` FOR UPDATE —
    // reproducing the exact `containers -> blobs` order of a bind/detach
    // carrying `containerRekeys`.
    const containerThenBlob = db.transaction(async (tx) => {
      const [pidRow] = await tx
        .select({ id: containers.id })
        .from(containers)
        .where(eq(containers.id, rootContainerId))
        .for("update");
      expect(pidRow?.id).toBe(rootContainerId);
      const pidResult = await tx.execute(sql`select pg_backend_pid() as pid`);
      blockerPid = Number(Reflect.get(pidResult.rows[0] ?? {}, "pid"));
      containerLocked();
      await proceedToBlobLock;
      const [blobRow] = await tx
        .select({ id: blobs.id })
        .from(blobs)
        .where(eq(blobs.id, blobId))
        .for("update");
      expect(blobRow?.id).toBe(blobId);
    });

    await containerReady;
    const markPromise = runMarkBlobBytesMissingWorkflow(db, blobId);
    await waitForPostgresLockWait({
      blockerPid,
      minimumWaiters: 1,
      queryFragment: "containers",
    });
    markWaiting();

    const [, notifications] = await Promise.all([
      containerThenBlob,
      markPromise,
    ]);
    expect(notifications).toHaveLength(1);
    expect(notifications[0]?.documentId).toBe(fixture.document.id);
    const [markedRow] = await db
      .select({ bytesMissingAt: blobs.bytesMissingAt })
      .from(blobs)
      .where(eq(blobs.id, blobId));
    expect(markedRow?.bytesMissingAt).toBeInstanceOf(Date);
  },
  30_000,
);
