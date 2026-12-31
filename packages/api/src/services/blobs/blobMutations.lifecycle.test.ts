import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  attachmentBindings,
  blobAuditObjects,
  containers,
  documents,
} from "@tearleads/api-shared/schema";
import type {
  AttachmentDetachAccessEventBody,
  KeyingCanonicalJson,
  VerifiedAttachmentBinding,
} from "@tearleads/crypto";
import { verifyAttachmentDetachEvent } from "@tearleads/crypto";
import type { TestUser } from "@tearleads/test-utils";
import { eq, inArray } from "drizzle-orm";
import {
  buildBindRequest,
  createDocumentFixture,
  type StoredContainerFixture,
  type StoredDocumentFixture,
  stageEncryptedBlob,
} from "../../../test/helpers/blobs/blobMutationFixtures";
import {
  bindMutationForTest,
  createMutationOwnerDocumentFixture,
} from "../../../test/helpers/blobs/mutationFixtures";
import { committedDocumentVersionVector } from "../../../test/helpers/documents/committedDocumentVersion";
import { createSignedAccessEvent } from "../../../test/helpers/keyingWriterProjectionKit";
import { createFailingRuntime } from "../../../test/helpers/serviceRuntime";
import { resolveCurrentBlobKekTargets } from "../../access/read/blobKekTargets";
import { BlobMutationError, detachBlobAttachment } from "./blobMutations";

async function buildDetachRequest(input: {
  readonly binding: VerifiedAttachmentBinding;
  readonly container: StoredContainerFixture;
  readonly document: StoredDocumentFixture;
  readonly owner: TestUser;
}) {
  const { binding, container, document, owner } = input;
  const body: AttachmentDetachAccessEventBody = {
    bindingId: binding.bindingId,
    blobId: binding.blobId,
    documentId: binding.documentId,
    documentManifestHash: document.bundle.manifestHash,
    eventType: "attachment.detach",
    slotId: binding.slotId,
  };
  const signed = await createSignedAccessEvent({
    body,
    dependencyManifestHashes: [
      document.bundle.manifestHash,
      container.bundle.manifestHash,
    ],
    objectId: binding.blobId,
    objectKind: "blob",
    organizationId: document.bundle.state.organizationId,
    previousManifestHash: null,
    signer: owner,
  });
  const verification = await verifyAttachmentDetachEvent({
    authorizingContainerPaths: [[container.bundle]],
    body: body as unknown as KeyingCanonicalJson,
    documentManifest: document.bundle,
    event: signed.event,
    expectedBindingId: binding.bindingId,
    principalPolicies: container.principalPolicies ?? [],
    signerPublicKey: owner.signing.signingPublicKey,
  });
  expect(verification.ok).toBe(true);

  return {
    authorizingContainerPathRefs: [
      [
        {
          containerId: container.bundle.state.containerId,
          manifestHash: container.bundle.manifestHash,
        },
      ],
    ],
    body,
    documentVersionVector: await committedDocumentVersionVector(
      binding.documentId,
    ),
    event: signed.event as unknown as Record<string, unknown>,
  };
}

async function loadAttachmentBinding(bindingId: string) {
  const [row] = await db
    .select()
    .from(attachmentBindings)
    .where(eq(attachmentBindings.id, bindingId))
    .limit(1);

  return row ?? null;
}

async function loadDocumentAndContainerUpdatedAt(input: {
  readonly containerId: string;
  readonly documentId: string;
}): Promise<{
  readonly containerUpdatedAt: Date;
  readonly documentUpdatedAt: Date;
}> {
  const [[documentRow], [containerRow]] = await Promise.all([
    db
      .select({ updatedAt: documents.updatedAt })
      .from(documents)
      .where(eq(documents.id, input.documentId))
      .limit(1),
    db
      .select({ updatedAt: containers.updatedAt })
      .from(containers)
      .where(eq(containers.id, input.containerId))
      .limit(1),
  ]);
  if (!documentRow) {
    throw new Error(`Expected document sync row for ${input.documentId}`);
  }
  if (!containerRow) {
    throw new Error(`Expected container sync row for ${input.containerId}`);
  }

  return {
    containerUpdatedAt: containerRow.updatedAt,
    documentUpdatedAt: documentRow.updatedAt,
  };
}

async function setDocumentAndContainerUpdatedAt(input: {
  readonly containerId: string;
  readonly documentId: string;
  readonly updatedAt: Date;
}): Promise<void> {
  await Promise.all([
    db
      .update(documents)
      .set({ updatedAt: input.updatedAt })
      .where(eq(documents.id, input.documentId)),
    db
      .update(containers)
      .set({ updatedAt: input.updatedAt })
      .where(eq(containers.id, input.containerId)),
  ]);
}

test("attachment writes tolerate publish failures", async () => {
  const publishedEvents: Array<Record<string, unknown>> = [];
  const failureRuntime = createFailingRuntime((event) =>
    publishedEvents.push(event),
  );
  const { container, document, owner } =
    await createMutationOwnerDocumentFixture();
  const documentId = document.bundle.state.documentId;
  const containerId = container.bundle.state.containerId;
  const firstBlobId = crypto.randomUUID();
  const firstStage = await stageEncryptedBlob(
    { blobId: firstBlobId, owner },
    failureRuntime,
  );
  const firstBind = await buildBindRequest({
    blobId: firstBlobId,
    container,
    document,
    expectedBindingId: null,
    owner,
    slotId: "slot-a",
    stagedBlob: firstStage,
  });
  const preBindUpdatedAt = new Date("2026-05-05T00:00:00.000Z");
  await setDocumentAndContainerUpdatedAt({
    containerId,
    documentId,
    updatedAt: preBindUpdatedAt,
  });
  const firstResponse = await bindMutationForTest({
    blobId: firstBlobId,
    owner,
    request: firstBind.request,
    serviceRuntime: failureRuntime,
  });
  expect(firstResponse.bindingId).toBe(firstBind.verifiedBinding.bindingId);
  expect(firstResponse.writeHeaderHash).toMatch(/^[0-9a-f]{64}$/);
  const firstTargets = await resolveCurrentBlobKekTargets(firstBlobId, db);
  expect(firstResponse.blobKeyTargetHash).toBe(firstTargets.blobKeyTargetHash);
  expect(firstTargets.activeBindingIds).toEqual([
    firstBind.verifiedBinding.bindingId,
  ]);
  const afterBindTimestamps = await loadDocumentAndContainerUpdatedAt({
    containerId,
    documentId,
  });
  expect(afterBindTimestamps.documentUpdatedAt.toISOString()).not.toBe(
    preBindUpdatedAt.toISOString(),
  );
  expect(afterBindTimestamps.containerUpdatedAt.toISOString()).toBe(
    afterBindTimestamps.documentUpdatedAt.toISOString(),
  );
  const replacementBlobId = crypto.randomUUID();
  const replacementStage = await stageEncryptedBlob({
    blobId: replacementBlobId,
    owner,
  });
  const replacementBind = await buildBindRequest({
    blobId: replacementBlobId,
    container,
    document,
    expectedBindingId: firstBind.verifiedBinding.bindingId,
    owner,
    slotId: "slot-a",
    stagedBlob: replacementStage,
  });
  const replacementResponse = await bindMutationForTest({
    blobId: replacementBlobId,
    owner,
    request: replacementBind.request,
  });
  expect(replacementResponse.bindingId).toBe(
    replacementBind.verifiedBinding.bindingId,
  );
  expect(
    (await loadAttachmentBinding(firstBind.verifiedBinding.bindingId))
      ?.detachedAt,
  ).toBeInstanceOf(Date);
  expect(
    (await loadAttachmentBinding(replacementBind.verifiedBinding.bindingId))
      ?.detachedAt,
  ).toBeNull();
  const preDetachUpdatedAt = new Date("2026-05-05T00:05:00.000Z");
  await setDocumentAndContainerUpdatedAt({
    containerId,
    documentId,
    updatedAt: preDetachUpdatedAt,
  });
  const detachRequest = await buildDetachRequest({
    binding: replacementBind.verifiedBinding,
    container,
    document,
    owner,
  });
  Reflect.set(detachRequest, "contentKeyBundle", 0);
  const detachResponse = await detachBlobAttachment(failureRuntime, {
    bindingId: replacementBind.verifiedBinding.bindingId,
    blobId: replacementBlobId,
    fingerprint: owner.fingerprint,
    request: detachRequest,
    sessionId: "test-session",
    userId: owner.userId,
  });
  expect(detachResponse.bindingId).toBe(
    replacementBind.verifiedBinding.bindingId,
  );
  expect(
    (await loadAttachmentBinding(replacementBind.verifiedBinding.bindingId))
      ?.detachedAt,
  ).toBeInstanceOf(Date);
  const afterDetachTimestamps = await loadDocumentAndContainerUpdatedAt({
    containerId,
    documentId,
  });
  expect(afterDetachTimestamps.documentUpdatedAt.toISOString()).not.toBe(
    preDetachUpdatedAt.toISOString(),
  );
  expect(afterDetachTimestamps.containerUpdatedAt.toISOString()).toBe(
    afterDetachTimestamps.documentUpdatedAt.toISOString(),
  );
  expect(publishedEvents).toHaveLength(2);
  // Attach, replace, and detach register every referenced blob generation
  // under the document's organization before pruning can drop its live row.
  const registeredBlobs = await db
    .select({
      blobId: blobAuditObjects.blobId,
      organizationId: blobAuditObjects.organizationId,
    })
    .from(blobAuditObjects)
    .where(inArray(blobAuditObjects.blobId, [firstBlobId, replacementBlobId]));
  expect(new Map(registeredBlobs.map((row) => [row.blobId, row]))).toEqual(
    new Map(
      [firstBlobId, replacementBlobId].map((blobId) => [
        blobId,
        { blobId, organizationId: document.bundle.state.organizationId },
      ]),
    ),
  );
});

test("bind rejects stale slots and targets outside its binding", async () => {
  const {
    container,
    document: firstDocument,
    owner,
  } = await createMutationOwnerDocumentFixture();
  const secondDocument = await createDocumentFixture({ container, owner });
  const blobId = crypto.randomUUID();
  const firstBind = await buildBindRequest({
    blobId,
    container,
    document: firstDocument,
    expectedBindingId: null,
    owner,
    slotId: "slot-a",
    stagedBlob: await stageEncryptedBlob({ blobId, owner }),
  });
  await bindMutationForTest({ blobId, owner, request: firstBind.request });

  const replacementBlobId = crypto.randomUUID();
  const staleReplacement = await buildBindRequest({
    blobId: replacementBlobId,
    container,
    document: firstDocument,
    expectedBindingId: null,
    owner,
    slotId: "slot-a",
    stagedBlob: await stageEncryptedBlob({ blobId: replacementBlobId, owner }),
  });
  await expect(
    bindMutationForTest({
      blobId: staleReplacement.verifiedBinding.blobId,
      owner,
      request: staleReplacement.request,
    }),
  ).rejects.toMatchObject(
    new BlobMutationError(
      "attachment binding previous binding id does not match expected binding id",
      409,
    ),
  );

  const unionTargetsBind = await buildBindRequest({
    activeBindings: [firstBind.verifiedBinding],
    blobId,
    container,
    document: secondDocument,
    documents: [firstDocument, secondDocument],
    expectedBindingId: null,
    owner,
    slotId: "slot-b",
  });
  await expect(
    bindMutationForTest({
      blobId,
      owner,
      request: unionTargetsBind.request,
    }),
  ).rejects.toThrow("Blob content-key target heads are stale");

  const sharedBind = await buildBindRequest({
    blobId,
    container,
    document: secondDocument,
    expectedBindingId: null,
    owner,
    slotId: "slot-b",
  });
  const sharedResponse = await bindMutationForTest({
    blobId,
    owner,
    request: sharedBind.request,
  });
  const sharedTargets = await resolveCurrentBlobKekTargets(blobId, db);
  expect(sharedResponse.blobKeyTargetHash).toBe(
    sharedTargets.blobKeyTargetHash,
  );
  expect([...sharedTargets.activeBindingIds].sort()).toEqual(
    [
      firstBind.verifiedBinding.bindingId,
      sharedBind.verifiedBinding.bindingId,
    ].sort(),
  );
  expect(sharedTargets.targets).toHaveLength(2);
});
