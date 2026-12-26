import { expect, test } from "bun:test";
import { getDefaultApiDatabaseKind } from "@tearleads/api-shared/postgres";
import { documents } from "@tearleads/api-shared/schema";
import { readKeyingCanonicalJson } from "@tearleads/crypto";
import { mergeVersionVectors } from "@tearleads/loro";
import { eq } from "drizzle-orm";
import {
  type DocumentVersionFixture,
  documentWithRoot,
} from "../../../test/helpers/attachmentDocumentVersionKit";
import {
  bindForTest,
  buildBind,
  stageBlob,
} from "../../../test/helpers/blobAttachmentKit";
import {
  createStagedBindWithSync,
  loadDocumentBindingsAndUpdates,
} from "../../../test/helpers/blobs/bindTestFixtures";
import { postJson } from "../../../test/helpers/containerMutationRoutes";
import { contentKeyEnvelopeFixture } from "../../../test/helpers/contentKeyEnvelope";
import { buildDocumentLinkRequest } from "../../../test/helpers/documentLinkMutation";
import { createSignedDocumentSyncRequest } from "../../../test/helpers/documentUpdateRequests";
import { createChildContainer } from "../../../test/helpers/keyingWriterProjectionChild";
import { kekStateFromContainerResponse } from "../../../test/helpers/keyingWriterProjectionKit";
import {
  holdAccessManifestHeadForUpdate,
  holdPostgresLock,
  waitForPostgresLockWait,
} from "../../../test/helpers/postgresConcurrency";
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
