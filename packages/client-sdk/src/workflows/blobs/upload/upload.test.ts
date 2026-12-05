import { expect, test } from "bun:test";
import {
  BLOB_CONTENT_KEY_KEM_WRAP_SUITE,
  type ContainerGrantPrincipalHead,
  deriveContainerKekWrappingPublicKey,
  type ReferencedPrincipalHead,
  toFingerprint,
} from "@tearleads/crypto";
import { createTestExecSql } from "@tearleads/test-utils";
import type { DocumentWriterProjectionResponse } from "@tearleads/validators/response";
import {
  checkedDocumentVersion,
  createBlobAttachmentBindResponse,
  createMultipartBlobStageFixture,
} from "../../../../test/helpers/data/blobUploadFixtures";
import {
  createContainerManifestFixture,
  createParentProjection,
  createParentProjectionUserKeyResolver,
} from "../../../../test/helpers/data/containerFixtures";
import { createResponse } from "../../../../test/helpers/data/documentFixtures";
import { createBlobAttachmentServiceFixture } from "../../../../test/helpers/workflows/blobAttachmentServiceFixture";
import { createMaterializedSyncFixture } from "../../../../test/helpers/workflows/materializedSyncFixture";
import { parseBlobEncryptedBytes } from "../../../data/blobs/attachments/readers";
import type { BlobBytes } from "../../../data/blobs/blobContracts";
import { readContainerState } from "../../../data/containers/shared/projection";
import { PrincipalPolicyBundleRepository } from "../../../data/persistence/principalPolicy/principalPolicyBundleRepository";
import { buildMaterializedDocumentCreatePlan } from "../../documents/create";

const MIN_MULTIPART_CHUNK_SIZE = 5 * 1024 * 1024;

test("uploadDocumentAttachment wraps blob keys with the blob content-key suite", async () => {
  const { author, resolveProjectionUserKey, secretKey, writerProjection } =
    await createMaterializedSyncFixture();
  const blobId = "550e8400-e29b-41d4-a716-446655440555";
  const bindingId = "550e8400-e29b-41d4-a716-446655440556";
  const slotId = "preview";
  const submittedResponses: {
    readonly contentKeyBundle: {
      readonly targets: readonly { readonly wrappingMetadata: unknown }[];
    };
  }[] = [];
  let requestedOrganizationId: string | undefined;
  const multipart = createMultipartBlobStageFixture({
    stageId: "stage-blob-suite",
  });
  const { getAssembledBytes, ...multipartApi } = multipart;
  const { close, execSql } = await createTestExecSql("blob-key-wrap-suite");

  const uploaded = await createBlobAttachmentServiceFixture({
    api: {
      ...multipartApi,
      bindBlobAttachment: async (requestBlobId, request, options) => {
        requestedOrganizationId =
          options?.expectedPaymentRequiredOrganizationId;
        const response = await createBlobAttachmentBindResponse({
          blobId: requestBlobId,
          documentManifest: writerProjection.documentManifest,
          request,
        });
        submittedResponses.push(response);
        return response;
      },
      getDocumentWriterProjection: async () => writerProjection,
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
    signedAt: "2026-04-27T00:00:00.000Z",
    slotId,
  });
  close();

  expect(uploaded?.blobId).toBe(blobId);
  expect(uploaded?.writerProjection).toBe(writerProjection);
  expect(requestedOrganizationId).toBe(author.organizationId);
  const stagedBytes = getAssembledBytes();
  if (!stagedBytes) {
    throw new Error("Expected staged encrypted blob bytes.");
  }
  const stagedEncryptedRecord = parseBlobEncryptedBytes(stagedBytes);
  expect(stagedEncryptedRecord.blobId).toBe(blobId);
  expect(stagedEncryptedRecord.byteLength).toBe(4);
  expect(stagedEncryptedRecord).not.toHaveProperty("contentKeyBundle");
  expect(stagedEncryptedRecord).not.toHaveProperty("targetHash");
  expect(submittedResponses[0]?.contentKeyBundle.targets).toEqual([
    expect.objectContaining({
      wrappingMetadata: expect.objectContaining({
        suite: BLOB_CONTENT_KEY_KEM_WRAP_SUITE,
      }),
    }),
  ]);
});

test("uploadDocumentAttachment stages binary v2 with multipart uploads", async () => {
  const { author, resolveProjectionUserKey, secretKey, writerProjection } =
    await createMaterializedSyncFixture();
  const blobId = "550e8400-e29b-41d4-a716-446655440565";
  const bindingId = "550e8400-e29b-41d4-a716-446655440566";
  const slotId = "preview";
  const multipart = createMultipartBlobStageFixture({
    stageId: "stage-multipart-upload",
    uploadId: "upload-multipart-upload",
  });
  const uploadedPartNumbers: number[] = [];
  const firstPartNumbers: number[] = [];
  const { close, execSql } = await createTestExecSql("multipart-blob-upload");

  const uploaded = await createBlobAttachmentServiceFixture({
    api: {
      getDocumentWriterProjection: async () => writerProjection,
      getMultipartBlobStage: multipart.getMultipartBlobStage,
      initiateMultipartBlobStage: async (request) => {
        firstPartNumbers.push(
          ...request.firstParts.map((part) => part.partNumber),
        );
        return multipart.initiateMultipartBlobStage(request);
      },
      bindBlobAttachment: async (requestBlobId, request) =>
        createBlobAttachmentBindResponse({
          blobId: requestBlobId,
          documentManifest: writerProjection.documentManifest,
          request,
        }),
      uploadMultipartBlobPartBytes: async (stageId, partNumber, request) => {
        const response = await multipart.uploadMultipartBlobPartBytes(
          stageId,
          partNumber,
          request,
        );
        uploadedPartNumbers.push(partNumber);
        return response;
      },
    },
    encapsulationSecretKey: secretKey,
    execSql,
  }).uploadDocumentAttachment({
    author,
    bindingId,
    blobId,
    bytes: new Uint8Array(MIN_MULTIPART_CHUNK_SIZE + 128) as BlobBytes,
    documentId: writerProjection.documentId,
    expectedBindingId: null,
    verifiedDocumentVersion: checkedDocumentVersion,
    multipart: { partSize: MIN_MULTIPART_CHUNK_SIZE },
    resolveProjectionUserKey,
    signedAt: "2026-04-27T00:00:00.000Z",
    slotId,
  });
  close();

  expect(uploaded?.blobId).toBe(blobId);
  expect(uploaded?.request.stagedBlob?.stageId).toBe("stage-multipart-upload");
  const encryptedBytes = multipart.getAssembledBytes();
  if (!encryptedBytes) {
    throw new Error("Expected assembled binary blob bytes");
  }
  const encryptedRecord = parseBlobEncryptedBytes(encryptedBytes);
  expect(encryptedRecord).toMatchObject({
    blobId,
    byteLength: MIN_MULTIPART_CHUNK_SIZE + 128,
    chunkCount: 2,
    chunkSize: MIN_MULTIPART_CHUNK_SIZE,
  });
  expect(encryptedRecord).not.toHaveProperty("contentKeyBundle");
  expect(encryptedRecord).not.toHaveProperty("targetHash");
  expect(uploadedPartNumbers.toSorted()).toEqual([1, 2]);
  // Both parts start at once, so both were described at initiation; the bind
  // that follows completes the stage.
  expect(firstPartNumbers).toEqual([1, 2]);
});

test("uploadDocumentAttachment refuses missing managed-policy evidence before staging", async () => {
  const {
    author,
    projection,
    resolveProjectionUserKey,
    secretKey,
    signingPublicKey,
    writerProjection,
  } = await createMaterializedSyncFixture();
  const projectionKek = projection.containerKeks[0];
  if (!projectionKek) {
    throw new Error("Expected projection KEK fixture");
  }
  const groupHead: ContainerGrantPrincipalHead = {
    keyEpoch: 1,
    keyFingerprint: await toFingerprint(
      new TextEncoder().encode("attachment-upload-group-key"),
    ),
    principalId: "attachment-upload-group",
    principalType: "group",
    stateHash: await toFingerprint(
      new TextEncoder().encode("attachment-upload-group-state"),
    ),
    version: 1,
  };
  const manifest = projection.path.at(-1);
  if (!manifest) throw new Error("Expected projection manifest");
  const containerKeyPublicKey =
    readContainerState(manifest).containerKeyPublicKey;
  if (!containerKeyPublicKey) throw new Error("Expected container public key");
  const managedManifest = await createContainerManifestFixture({
    containerKeyPublicKey,
    author,
    containerId: projection.containerId,
    containerKeyEpochId: projectionKek.containerKeyEpochId,
    directGrants: [
      {
        accessLevel: "admin",
        subjectId: author.signerUserId,
        subjectType: "user",
      },
      {
        accessLevel: "write",
        subjectId: groupHead.principalId,
        subjectType: "group",
      },
    ],
    eventId: "event-attachment-upload-managed-policy",
    metadataDocumentId: "metadata-attachment-upload-managed-policy",
    organizationId: projection.organizationId,
    referencedPrincipalHeads: [groupHead],
    signingPublicKey,
  });
  const managedWriterProjection: DocumentWriterProjectionResponse = {
    ...writerProjection,
    authorizingContainerPaths: [
      {
        ...projection,
        path: [managedManifest as unknown as (typeof projection.path)[number]],
      },
    ],
  };
  const requests: Array<{
    organizationId: string;
    references: readonly ReferencedPrincipalHead[];
  }> = [];
  const { close, execSql } = await createTestExecSql(
    "attachment-upload-policy-warmer",
  );
  try {
    await new PrincipalPolicyBundleRepository(
      execSql,
    ).ensurePrincipalPolicyTables();
    await expect(
      createBlobAttachmentServiceFixture({
        api: {
          ...createMultipartBlobStageFixture(),
          bindBlobAttachment: async () => {
            throw new Error("Unexpected bind");
          },
          getDocumentWriterProjection: async () => managedWriterProjection,
        },
        encapsulationSecretKey: secretKey,
        execSql,
      }).uploadDocumentAttachment({
        author,
        blobId: "550e8400-e29b-41d4-a716-446655440567",
        bytes: new Uint8Array([1, 2, 3]) as BlobBytes,
        documentId: writerProjection.documentId,
        expectedBindingId: null,
        verifiedDocumentVersion: checkedDocumentVersion,
        resolveProjectionUserKey,
        slotId: "preview",
        warmReferencedPrincipalPolicies: async (request) => {
          requests.push(request);
          throw new Error("Attachment upload policy warmer reached");
        },
        writerProjection: managedWriterProjection,
      }),
    ).rejects.toThrow("Projection omits required principal policy evidence");
    expect(requests).toEqual([]);
  } finally {
    close();
  }
});

test("uploadDocumentAttachment rejects substituted containerKeyPublicKey before staging", async () => {
  const parent = await createParentProjection();
  const resolveProjectionUserKey =
    createParentProjectionUserKeyResolver(parent);
  const materializedCreate = await buildMaterializedDocumentCreatePlan({
    author: parent.author,
    containerProjection: parent.projection,
    contentKey: crypto.getRandomValues(new Uint8Array(32)),
    documentId: "550e8400-e29b-41d4-a716-446655440112",
    eventId: "event-substituted-kek-blob",
    signedAt: "2026-04-27T00:00:00.000Z",
    targetSecretKey: parent.secretKey,
    trustedLocalProjection: true,
  });
  const response = createResponse(materializedCreate.plan);
  const leaf = parent.projection.path[0];
  if (!leaf) throw new Error("Expected root manifest");
  const attackerPublicKey = await deriveContainerKekWrappingPublicKey({
    containerId: parent.projection.containerId,
    keyMaterial: crypto.getRandomValues(new Uint8Array(32)),
  });
  const tamperedLeaf = {
    ...leaf,
    state: {
      ...leaf.state,
      containerKeyPublicKey: attackerPublicKey,
    },
  };
  const tamperedProjection = {
    ...parent.projection,
    path: [tamperedLeaf],
  };
  const writerProjection: DocumentWriterProjectionResponse = {
    policyEvidence: {
      organization: null,
      organizationPayloads: [],
      groups: [],
    },
    authorizingContainerPaths: [tamperedProjection],
    contentKeyBundle: response.contentKeyBundle,
    documentContainerManifestHistory: [
      ...tamperedProjection.path,
      ...tamperedProjection.containerKeks.flatMap(
        (kek) => kek.containerManifestHistory,
      ),
    ],
    documentId: response.id,
    documentKekTargets: response.documentKekTargets,
    documentManifest: response.accessManifest,
    documentManifestContainerPaths: [[...tamperedProjection.path]],
    documentManifestHistory: [],
  };
  let stageCalled = false;
  let bindCalled = false;
  const multipart = createMultipartBlobStageFixture();
  const { close, execSql } = await createTestExecSql("substituted-blob-kek");

  await expect(
    createBlobAttachmentServiceFixture({
      api: {
        ...multipart,
        bindBlobAttachment: async () => {
          bindCalled = true;
          throw new Error("Unexpected bind");
        },
        getDocumentWriterProjection: async () => writerProjection,
        initiateMultipartBlobStage: async (request) => {
          stageCalled = true;
          return multipart.initiateMultipartBlobStage(request);
        },
      },
      encapsulationSecretKey: parent.secretKey,
      execSql,
    }).uploadDocumentAttachment({
      author: parent.author,
      blobId: "550e8400-e29b-41d4-a716-446655440113",
      bytes: new Uint8Array([8, 9, 10]) as BlobBytes,
      documentId: writerProjection.documentId,
      expectedBindingId: null,
      verifiedDocumentVersion: checkedDocumentVersion,
      resolveProjectionUserKey,
      signedAt: "2026-04-27T00:00:00.000Z",
      slotId: "preview",
    }),
  ).rejects.toThrow("state mismatch");
  close();
  expect(stageCalled).toBe(false);
  expect(bindCalled).toBe(false);
});
