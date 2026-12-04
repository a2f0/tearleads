import { expect, test } from "bun:test";
import { KeyingVerificationError } from "@tearleads/crypto";
import { createTestExecSql } from "@tearleads/test-utils";
import {
  checkedDocumentVersion,
  createBlobAttachmentBindResponse,
  createMultipartBlobStageFixture,
} from "../../../../test/helpers/data/blobUploadFixtures";
import { createBlobAttachmentServiceFixture } from "../../../../test/helpers/workflows/blobAttachmentServiceFixture";
import { createMaterializedSyncFixture } from "../../../../test/helpers/workflows/materializedSyncFixture";
import type { BlobBytes } from "../../../data/blobs/blobContracts";

test("uploadDocumentAttachment refetches writer projection after a stale container KEK path", async () => {
  const { author, resolveProjectionUserKey, secretKey, writerProjection } =
    await createMaterializedSyncFixture();
  const [firstPath, ...restPaths] = writerProjection.authorizingContainerPaths;
  const [firstKek, ...restKeks] = firstPath?.containerKeks ?? [];
  if (!firstPath || !firstKek) {
    throw new Error("Expected authorizing container KEK in sync fixture");
  }
  const staleWriterProjection = {
    ...writerProjection,
    authorizingContainerPaths: [
      {
        ...firstPath,
        containerKeks: [
          { ...firstKek, parentContainerKeyEpochId: "stale-parent-epoch" },
          ...restKeks,
        ],
      },
      ...restPaths,
    ],
  };
  let useFreshProjection = false;
  const blobId = "550e8400-e29b-41d4-a716-446655440565";
  const bindingId = "550e8400-e29b-41d4-a716-446655440566";
  const slotId = "preview";
  const evictedDocumentIds: string[] = [];
  let projectionRequestCount = 0;
  let stageCount = 0;
  // Binding completes the stage, so one bind means one completed stage.
  let bindCount = 0;
  const multipart = createMultipartBlobStageFixture({
    stageId: "stage-stale-blob-upload",
  });
  const { close, execSql } = await createTestExecSql("blob-projection-retry");

  const uploaded = await createBlobAttachmentServiceFixture({
    api: {
      ...multipart,
      bindBlobAttachment: async (requestBlobId, request) => {
        bindCount += 1;
        return createBlobAttachmentBindResponse({
          blobId: requestBlobId,
          documentManifest: writerProjection.documentManifest,
          request,
        });
      },
      evictDocumentWriterProjection: (documentId) => {
        evictedDocumentIds.push(documentId);
        useFreshProjection = true;
      },
      getDocumentWriterProjection: async (documentId) => {
        if (documentId !== writerProjection.documentId) {
          return null;
        }

        projectionRequestCount += 1;
        return useFreshProjection ? writerProjection : staleWriterProjection;
      },
      initiateMultipartBlobStage: async (request) => {
        stageCount += 1;
        return multipart.initiateMultipartBlobStage(request);
      },
    },
    encapsulationSecretKey: secretKey,
    execSql,
  }).uploadDocumentAttachment({
    author,
    bindingId,
    blobId,
    bytes: new Uint8Array([1, 2, 3, 4]) as BlobBytes,
    documentId: writerProjection.documentId,
    expectedBindingId: null,
    verifiedDocumentVersion: checkedDocumentVersion,
    resolveProjectionUserKey,
    slotId,
  });
  close();

  expect(uploaded?.writerProjection).toBe(writerProjection);
  expect(evictedDocumentIds).toEqual([writerProjection.documentId]);
  expect(projectionRequestCount).toBe(2);
  expect(stageCount).toBe(1);
  expect(bindCount).toBe(1);
  expect(uploaded?.bindingId).toBe(bindingId);
});

test("uploadDocumentAttachment does not retry identity failures that resemble stale unwraps", async () => {
  const { author, secretKey, writerProjection } =
    await createMaterializedSyncFixture();
  const integrityError = new KeyingVerificationError(
    "object_mismatch",
    "Container writer projection KEK identity could not be unwrapped",
  );
  const { close, execSql } = await createTestExecSql(
    "blob-projection-identity-failure",
  );
  let evictions = 0;
  let projectionRequests = 0;
  let stageRequests = 0;
  const multipart = createMultipartBlobStageFixture();

  try {
    await expect(
      createBlobAttachmentServiceFixture({
        api: {
          ...multipart,
          bindBlobAttachment: async () => null,
          evictDocumentWriterProjection: () => {
            evictions += 1;
          },
          getDocumentWriterProjection: async () => {
            projectionRequests += 1;
            return writerProjection;
          },
          initiateMultipartBlobStage: async (request) => {
            stageRequests += 1;
            return multipart.initiateMultipartBlobStage(request);
          },
        },
        encapsulationSecretKey: secretKey,
        execSql,
      }).uploadDocumentAttachment({
        author,
        bytes: new Uint8Array([1, 2, 3]) as BlobBytes,
        documentId: writerProjection.documentId,
        expectedBindingId: null,
        verifiedDocumentVersion: checkedDocumentVersion,
        resolveProjectionUserKey: async () => {
          throw integrityError;
        },
        slotId: "identity-failure",
      }),
    ).rejects.toBe(integrityError);
    expect(evictions).toBe(0);
    expect(projectionRequests).toBe(1);
    expect(stageRequests).toBe(0);
  } finally {
    close();
  }
});
