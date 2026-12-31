import { expect, test } from "bun:test";
import { db, getDefaultApiDatabaseKind } from "@tearleads/api-shared/postgres";
import {
  attachmentBindings,
  blobContentKeyEpochs,
  blobs,
  documents,
} from "@tearleads/api-shared/schema";
import { and, eq, isNull } from "drizzle-orm";
import {
  bindForTest,
  buildBind,
  stageBlob,
} from "../../../../test/helpers/blobs/blobAttachmentKit";
import { runSynchronizedLockRace } from "../../../../test/helpers/blobWorkflows/lockRaceFixtures";
import { buildDocumentPurgeRequest } from "../../../../test/helpers/documents/documentPurge";
import { settleRaceOutcome } from "../../../../test/helpers/documentWorkflows/syncMutationFixtures";
import {
  createDocument,
  registeredRoot,
} from "../../../../test/helpers/keyingWriterProjectionKit";
import { runPurgeDocumentWorkflow } from "./purgeDocument";

async function createPurgeBindRaceFixture() {
  const { owner, root } = await registeredRoot();
  const sourceDocument = await createDocument({ owner, root });
  const destinationDocument = await createDocument({ owner, root });
  const blobId = crypto.randomUUID();
  const initialBind = await buildBind({
    blobId,
    document: sourceDocument,
    owner,
    root,
    slotId: "purge-race-source",
    stagedBlob: await stageBlob(owner, blobId),
  });
  await bindForTest({
    blobId,
    owner,
    request: initialBind.request,
  });
  const racingBind = await buildBind({
    blobId,
    document: destinationDocument,
    owner,
    root,
    slotId: "purge-race-destination",
  });
  const purgeRequest = await buildDocumentPurgeRequest({
    documentId: sourceDocument.id,
    documentManifestHash: sourceDocument.manifestHash,
    owner,
    root,
  });
  return {
    blobId,
    destinationDocument,
    owner,
    racingBind,
    runPurge: () =>
      runPurgeDocumentWorkflow(db, {
        documentId: sourceDocument.id,
        fingerprint: owner.fingerprint,
        request: purgeRequest,
        userId: owner.userId,
      }),
    runRacingBind: () =>
      bindForTest({
        blobId,
        owner,
        request: racingBind.request,
      }),
    sourceDocument,
  };
}

async function readBlobDereferencedAt(blobId: string): Promise<Date | null> {
  const [blob] = await db
    .select({ dereferencedAt: blobs.dereferencedAt })
    .from(blobs)
    .where(eq(blobs.id, blobId));
  if (!blob) {
    throw new Error(`Expected blob row ${blobId}`);
  }
  return blob.dereferencedAt;
}

test.skipIf(getDefaultApiDatabaseKind() !== "postgres")(
  "a bind that reaches blob mutation first survives document purge",
  async () => {
    const fixture = await createPurgeBindRaceFixture();
    const [, purgeResult] = await runSynchronizedLockRace({
      acquireLock: async (tx) => {
        await tx
          .select({ id: blobContentKeyEpochs.id })
          .from(blobContentKeyEpochs)
          .where(eq(blobContentKeyEpochs.blobId, fixture.blobId))
          .for("update");
      },
      firstQueryFragment: "blob_content_key_epochs",
      secondQueryFragment: "access_manifest_heads",
      startFirst: fixture.runRacingBind,
      startSecond: fixture.runPurge,
    });
    expect(purgeResult.response.documentId).toBe(fixture.sourceDocument.id);
    const destinationBindings = await db
      .select({ id: attachmentBindings.id })
      .from(attachmentBindings)
      .where(
        and(
          eq(attachmentBindings.documentId, fixture.destinationDocument.id),
          isNull(attachmentBindings.detachedAt),
        ),
      );
    expect(destinationBindings).toEqual([
      { id: fixture.racingBind.binding.bindingId },
    ]);
    expect(await readBlobDereferencedAt(fixture.blobId)).toBeNull();
  },
  30_000,
);

test.skipIf(getDefaultApiDatabaseKind() !== "postgres")(
  "a purge that reaches blob mutation first rejects a stale bind",
  async () => {
    const fixture = await createPurgeBindRaceFixture();
    const [purgeResult, bindResult] = await runSynchronizedLockRace({
      acquireLock: async (tx) => {
        await tx
          .select({ id: documents.id })
          .from(documents)
          .where(eq(documents.id, fixture.sourceDocument.id))
          .for("update");
      },
      firstQueryFragment: "documents",
      secondQueryFragment: "access_manifest_heads",
      startFirst: fixture.runPurge,
      startSecond: () => settleRaceOutcome(fixture.runRacingBind()),
    });
    expect(purgeResult.response.documentId).toBe(fixture.sourceDocument.id);
    expect(bindResult).toMatchObject({
      error: { status: 409 },
      kind: "rejected",
    });
    const destinationBindings = await db
      .select({ id: attachmentBindings.id })
      .from(attachmentBindings)
      .where(eq(attachmentBindings.documentId, fixture.destinationDocument.id));
    expect(destinationBindings).toEqual([]);
    expect(await readBlobDereferencedAt(fixture.blobId)).toBeInstanceOf(Date);
  },
  30_000,
);
