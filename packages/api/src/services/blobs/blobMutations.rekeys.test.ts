import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import type { AttachmentDetachAccessEventBody } from "@tearleads/crypto";
import { runtime } from "../../../test/helpers/blobs/blobMutationFixtures";
import {
  bindMutationForTest,
  createRekeyedBlobBindScenario,
} from "../../../test/helpers/blobs/mutationFixtures";
import {
  appendUnexpectedUserWrapToRekey,
  buildRootContainerRekeyMutation,
} from "../../../test/helpers/containers/containerRekey";
import { committedDocumentVersionVector } from "../../../test/helpers/documents/committedDocumentVersion";
import { createSignedAccessEvent } from "../../../test/helpers/keyingWriterProjectionKit";
import { resolveCurrentBlobKekTargets } from "../../access/read/blobKekTargets";
import { getCurrentContainerKeyEpoch } from "../../access/read/containerKekStore";
import type { PublishedRealtimeEvent } from "../../realtime/publishedRealtimeEvents";
import { detachBlobAttachment } from "./blobMutations";

test("bindBlobAttachment applies optional container rekeys before target validation", async () => {
  const { bind, blobId, container, document, owner, rekey } =
    await createRekeyedBlobBindScenario();

  const published: PublishedRealtimeEvent[] = [];
  const publishingRuntime = {
    ...runtime,
    eventPublisher: {
      publish: async (event: PublishedRealtimeEvent) => {
        published.push(event);
      },
    },
  };
  const response = await bindMutationForTest({
    blobId,
    owner,
    request: bind.request,
    serviceRuntime: publishingRuntime,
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
      event: { ...detachEvent.event },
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
  const { bind, blobId, container, owner } =
    await createRekeyedBlobBindScenario();
  if (!bind.request.stagedBlob) {
    throw new Error("Expected staged blob request");
  }
  bind.request.stagedBlob.writeHeader = {
    ...bind.request.stagedBlob.writeHeader,
    version: 2,
  };

  await expect(
    bindMutationForTest({ blobId, owner, request: bind.request }),
  ).rejects.toMatchObject({ status: 400 });
  const currentRootEpoch = await getCurrentContainerKeyEpoch(
    container.kekState.containerId,
    db,
  );
  expect(currentRootEpoch?.id).toBe(container.kekState.containerKeyEpochId);
});

test("bindBlobAttachment rejects invalid optional container rekeys", async () => {
  const { bind, blobId, container, owner } =
    await createRekeyedBlobBindScenario({
      mutateRekey: appendUnexpectedUserWrapToRekey,
    });

  await expect(
    bindMutationForTest({ blobId, owner, request: bind.request }),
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
