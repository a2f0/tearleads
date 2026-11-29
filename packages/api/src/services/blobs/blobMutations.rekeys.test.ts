import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import type { AttachmentDetachAccessEventBody } from "@tearleads/crypto";
import { createTestUser } from "@tearleads/test-utils";
import {
  bootstrapRoot,
  buildBindRequest,
  createDocumentFixture,
  registerOnly,
  runtime,
  stageEncryptedBlob,
} from "../../../test/helpers/blobMutationFixtures";
import { committedDocumentVersionVector } from "../../../test/helpers/committedDocumentVersion";
import {
  appendUnexpectedUserWrapToRekey,
  buildRootContainerRekeyMutation,
} from "../../../test/helpers/containerRekey";
import { createSignedAccessEvent } from "../../../test/helpers/keyingWriterProjectionKit";
import { resolveCurrentBlobKekTargets } from "../../access/read/blobKekTargets";
import { getCurrentContainerKeyEpoch } from "../../access/read/containerKekStore";
import type { PublishedRealtimeEvent } from "../../realtime/publishedRealtimeEvents";
import { bindBlobAttachment, detachBlobAttachment } from "./blobMutations";

test("bindBlobAttachment applies optional container rekeys before target validation", async () => {
  const owner = createTestUser();
  await registerOnly(owner);
  const container = await bootstrapRoot(owner);
  const rekey = await buildRootContainerRekeyMutation({
    previous: container,
    signer: owner,
  });
  const document = await createDocumentFixture({
    container: rekey.container,
    owner,
  });
  const blobId = crypto.randomUUID();
  const bind = await buildBindRequest({
    blobId,
    container: rekey.container,
    document,
    expectedBindingId: null,
    owner,
    slotId: "preview",
    stagedBlob: await stageEncryptedBlob({
      blobId,
      owner,
    }),
  });
  bind.request.containerRekeys = [rekey.request];

  const published: PublishedRealtimeEvent[] = [];
  const publishingRuntime = {
    ...runtime,
    eventPublisher: {
      publish: async (event: PublishedRealtimeEvent) => {
        published.push(event);
      },
    },
  };
  const response = await bindBlobAttachment(publishingRuntime, {
    blobId,
    fingerprint: owner.fingerprint,
    request: bind.request,
    sessionId: "test-session",
    userId: owner.userId,
  });

  const targets = await resolveCurrentBlobKekTargets(blobId, db);
  expect(response.blobKeyTargetHash).toBe(targets.blobKeyTargetHash);
  expect(targets.linkedContainerKeyEpochIds).toEqual([
    rekey.container.kekState.containerKeyEpochId,
  ]);
  const currentRootEpoch = await getCurrentContainerKeyEpoch(
    container.kekState.containerId,
    db,
  );
  expect(currentRootEpoch?.id).toBe(
    rekey.container.kekState.containerKeyEpochId,
  );
  expect(published).toContainEqual(
    expect.objectContaining({
      containerId: container.kekState.containerId,
      eventType: "container.rekey",
      type: "container_mutation_created",
    }),
  );

  // Detach with inline containerRekeys must also publish container.rekey.
  const rekey2 = await buildRootContainerRekeyMutation({
    previous: rekey.container,
    signer: owner,
  });
  const detachBody: AttachmentDetachAccessEventBody = {
    bindingId: response.bindingId,
    blobId,
    documentId: document.bundle.state.documentId,
    documentManifestHash: document.bundle.manifestHash,
    eventType: "attachment.detach",
    slotId: "preview",
  };
  const detachEvent = await createSignedAccessEvent({
    body: detachBody,
    dependencyManifestHashes: [
      document.bundle.manifestHash,
      rekey2.container.bundle.manifestHash,
    ],
    objectId: blobId,
    objectKind: "blob",
    organizationId: document.bundle.state.organizationId,
    previousManifestHash: null,
    signer: owner,
  });
  published.length = 0;
  await detachBlobAttachment(publishingRuntime, {
    bindingId: response.bindingId,
    blobId,
    fingerprint: owner.fingerprint,
    request: {
      authorizingContainerPathRefs: [
        [
          {
            containerId: rekey2.container.bundle.state.containerId,
            manifestHash: rekey2.container.bundle.manifestHash,
          },
        ],
      ],
      body: detachBody,
      containerRekeys: [rekey2.request],
      documentVersionVector: await committedDocumentVersionVector(
        document.bundle.state.documentId,
      ),
      event: detachEvent.event as unknown as Record<string, unknown>,
    },
    sessionId: "test-session",
    userId: owner.userId,
  });
  expect(published).toContainEqual(
    expect.objectContaining({
      containerId: container.kekState.containerId,
      eventType: "container.rekey",
      type: "container_mutation_created",
    }),
  );
});

test("bindBlobAttachment rolls back optional rekeys when blob write validation fails", async () => {
  const owner = createTestUser();
  await registerOnly(owner);
  const container = await bootstrapRoot(owner);
  const rekey = await buildRootContainerRekeyMutation({
    previous: container,
    signer: owner,
  });
  const document = await createDocumentFixture({
    container: rekey.container,
    owner,
  });
  const blobId = crypto.randomUUID();
  const bind = await buildBindRequest({
    blobId,
    container: rekey.container,
    document,
    expectedBindingId: null,
    owner,
    slotId: "preview",
    stagedBlob: await stageEncryptedBlob({
      blobId,
      owner,
    }),
  });
  bind.request.containerRekeys = [rekey.request];
  if (!bind.request.stagedBlob) {
    throw new Error("Expected staged blob request");
  }
  bind.request.stagedBlob.writeHeader = {
    ...bind.request.stagedBlob.writeHeader,
    version: 2,
  };

  await expect(
    bindBlobAttachment(runtime, {
      blobId,
      fingerprint: owner.fingerprint,
      request: bind.request,
      sessionId: "test-session",
      userId: owner.userId,
    }),
  ).rejects.toMatchObject({
    status: 400,
  });
  const currentRootEpoch = await getCurrentContainerKeyEpoch(
    container.kekState.containerId,
    db,
  );
  expect(currentRootEpoch?.id).toBe(container.kekState.containerKeyEpochId);
});

test("bindBlobAttachment rejects invalid optional container rekeys", async () => {
  const owner = createTestUser();
  await registerOnly(owner);
  const container = await bootstrapRoot(owner);
  const rekey = await buildRootContainerRekeyMutation({
    previous: container,
    signer: owner,
  });
  appendUnexpectedUserWrapToRekey(rekey.request);
  const document = await createDocumentFixture({
    container: rekey.container,
    owner,
  });
  const blobId = crypto.randomUUID();
  const bind = await buildBindRequest({
    blobId,
    container: rekey.container,
    document,
    expectedBindingId: null,
    owner,
    slotId: "preview",
    stagedBlob: await stageEncryptedBlob({
      blobId,
      owner,
    }),
  });
  bind.request.containerRekeys = [rekey.request];

  await expect(
    bindBlobAttachment(runtime, {
      blobId,
      fingerprint: owner.fingerprint,
      request: bind.request,
      sessionId: "test-session",
      userId: owner.userId,
    }),
  ).rejects.toMatchObject({
    message: "container key wrap is not justified by its manifest",
    status: 409,
  });
  const currentRootEpoch = await getCurrentContainerKeyEpoch(
    container.kekState.containerId,
    db,
  );
  expect(currentRootEpoch?.id).toBe(container.kekState.containerKeyEpochId);
});
