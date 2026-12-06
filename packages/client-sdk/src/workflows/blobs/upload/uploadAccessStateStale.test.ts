import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import type {
  BlobAttachmentBindRequest,
  DocumentSyncRequest,
} from "@tearleads/validators/request";
import { BLOB_MUTATION_ERROR_CODES } from "@tearleads/validators/response";
import {
  checkedDocumentVersion,
  createBlobAttachmentBindResponse,
  createMultipartBlobStageFixture,
} from "../../../../test/helpers/data/blobUploadFixtures";
import { createTestTrustedUserIdentityLookupResolver } from "../../../../test/helpers/data/trustedUserIdentity";
import { createBlobAttachmentServiceFixture } from "../../../../test/helpers/workflows/blobAttachmentServiceFixture";
import { createMaterializedSyncFixture } from "../../../../test/helpers/workflows/materializedSyncFixture";
import type { BlobBytes } from "../../../data/blobs/blobContracts";
import { MAX_ACCESS_STATE_REFRESHES } from "./bindAtDocumentVersion";
import { BLOB_BIND_TRACE_PATTERN } from "./bindTrace";

const STALE_ACCESS_FAILURE = {
  code: BLOB_MUTATION_ERROR_CODES.attachmentAccessStateStale,
  kind: "http" as const,
  message: "authorizingContainerPathRefs[0][0] is stale",
  status: 409,
};

const CARRIED_SYNC = {
  outgoingUpdates: [{ id: "550e8400-e29b-41d4-a716-446655440778" }],
} as unknown as DocumentSyncRequest;

test("uploadDocumentAttachment replans on 409 attachment_access_state_stale while reusing the completed stage", async () => {
  const { author, resolveProjectionUserKey, secretKey, writerProjection } =
    await createMaterializedSyncFixture();
  const blobId = crypto.randomUUID();
  const multipart = createMultipartBlobStageFixture({
    stageId: `stage-${blobId}`,
  });
  const binds: BlobAttachmentBindRequest[] = [];
  const evicted: string[] = [];
  const logs: string[] = [];
  const reported: string[] = [];
  let stageInitiations = 0;
  let projectionFetches = 0;
  let staleRetries = 0;
  let recordedFailure:
    | (typeof STALE_ACCESS_FAILURE & { readonly report: () => void })
    | null = null;
  const { close, execSql } = await createTestExecSql(`access-stale-${blobId}`);

  try {
    const uploaded = await createBlobAttachmentServiceFixture({
      api: {
        ...multipart,
        bindBlobAttachment: async (requestBlobId, request) => {
          binds.push(request);
          if (binds.length === 1) {
            recordedFailure = {
              ...STALE_ACCESS_FAILURE,
              report: () => reported.push(STALE_ACCESS_FAILURE.message),
            };
            return null;
          }
          return createBlobAttachmentBindResponse({
            blobId: requestBlobId,
            documentManifest: writerProjection.documentManifest,
            request,
          });
        },
        evictDocumentWriterProjection: (documentId) => {
          evicted.push(documentId);
        },
        getDocumentWriterProjection: async () => {
          projectionFetches += 1;
          return writerProjection;
        },
        getRequestFailure: ({ method, path }) =>
          method === "POST" && path === `/blobs/${blobId}/attachment-bindings`
            ? recordedFailure
            : null,
        initiateMultipartBlobStage: async (request) => {
          stageInitiations += 1;
          return multipart.initiateMultipartBlobStage(request);
        },
      },
      encapsulationSecretKey: secretKey,
      execSql,
      log: (message) => logs.push(message),
    }).uploadDocumentAttachment({
      author,
      blobId,
      bytes: new Uint8Array([9, 8, 7, 6]) as BlobBytes,
      documentId: writerProjection.documentId,
      documentSync: CARRIED_SYNC,
      expectedBindingId: null,
      onAccessStateStaleRetry: () => {
        staleRetries += 1;
      },
      resolveProjectionUserKey,
      slotId: "photo",
      verifiedDocumentVersion: checkedDocumentVersion,
    });

    expect(uploaded?.blobId).toBe(blobId);
    expect(stageInitiations).toBe(1);
    expect(projectionFetches).toBe(2);
    expect(evicted).toEqual([writerProjection.documentId]);
    expect(staleRetries).toBe(1);
    expect(reported).toEqual([]);
    expect(binds).toHaveLength(2);
    expect(binds[0]?.stagedBlob?.stageId).toBe(`stage-${blobId}`);
    expect(binds[1]?.stagedBlob?.stageId).toBe(`stage-${blobId}`);
    // Carried documentSync was signed against the initial projection and is
    // dropped on replan so the queued document row syncs on its own.
    expect(binds[0]?.documentSync).toEqual(CARRIED_SYNC);
    expect(binds[1]?.documentSync).toBeUndefined();
    expect(logs).toEqual([
      `Documents: blob bind failed document=${writerProjection.documentId} blob=${blobId} status=409 code=attachment_access_state_stale carried=true action=retry-projection`,
    ]);
    expect(logs[0]?.replace(/^Documents: /u, "")).toMatch(
      BLOB_BIND_TRACE_PATTERN,
    );
  } finally {
    close();
  }
});

test("uploadDocumentAttachment bounds stale-access replans and reports once exhausted", async () => {
  const { author, resolveProjectionUserKey, secretKey, writerProjection } =
    await createMaterializedSyncFixture();
  const blobId = crypto.randomUUID();
  const multipart = createMultipartBlobStageFixture({
    stageId: `stage-${blobId}`,
  });
  let bindAttempts = 0;
  let stageInitiations = 0;
  const logs: string[] = [];
  const reported: string[] = [];
  let recordedFailure:
    | (typeof STALE_ACCESS_FAILURE & { readonly report: () => void })
    | null = null;
  const { close, execSql } = await createTestExecSql(
    `access-stale-exhaust-${blobId}`,
  );

  try {
    const uploaded = await createBlobAttachmentServiceFixture({
      api: {
        ...multipart,
        bindBlobAttachment: async () => {
          bindAttempts += 1;
          recordedFailure = {
            ...STALE_ACCESS_FAILURE,
            report: () => reported.push(`attempt-${bindAttempts}`),
          };
          return null;
        },
        getDocumentWriterProjection: async () => writerProjection,
        getRequestFailure: ({ method, path }) =>
          method === "POST" && path === `/blobs/${blobId}/attachment-bindings`
            ? recordedFailure
            : null,
        initiateMultipartBlobStage: async (request) => {
          stageInitiations += 1;
          return multipart.initiateMultipartBlobStage(request);
        },
      },
      encapsulationSecretKey: secretKey,
      execSql,
      log: (message) => logs.push(message),
    }).uploadDocumentAttachment({
      author,
      blobId,
      bytes: new Uint8Array([1, 2, 3]) as BlobBytes,
      documentId: writerProjection.documentId,
      expectedBindingId: null,
      resolveProjectionUserKey,
      slotId: "photo",
      verifiedDocumentVersion: checkedDocumentVersion,
    });

    expect(uploaded).toBeNull();
    expect(stageInitiations).toBe(1);
    expect(bindAttempts).toBe(MAX_ACCESS_STATE_REFRESHES + 1);
    expect(reported).toEqual([`attempt-${MAX_ACCESS_STATE_REFRESHES + 1}`]);
    expect(logs).toHaveLength(MAX_ACCESS_STATE_REFRESHES + 1);
    expect(logs.at(-1)).toBe(
      `Documents: blob bind failed document=${writerProjection.documentId} blob=${blobId} status=409 code=attachment_access_state_stale carried=false action=stop`,
    );
  } finally {
    close();
  }
});

test("uploadDocumentAttachment fails closed if a stale-access projection refresh switches organizations", async () => {
  const first = await createMaterializedSyncFixture({
    organizationId: "org-1",
    userId: "user-1",
  });
  const second = await createMaterializedSyncFixture({
    documentId: first.writerProjection.documentId,
    organizationId: "org-2",
    userId: "user-2",
  });
  const blobId = crypto.randomUUID();
  const multipart = createMultipartBlobStageFixture({
    stageId: `stage-${blobId}`,
  });
  let bindAttempts = 0;
  let projectionFetches = 0;
  let recordedFailure:
    | (typeof STALE_ACCESS_FAILURE & { readonly report: () => void })
    | null = null;
  const { close, execSql } = await createTestExecSql(
    `access-stale-org-${blobId}`,
  );
  const resolveProjectionUserKey = createTestTrustedUserIdentityLookupResolver(
    async (userId: string) =>
      userId === first.author.signerUserId
        ? first.resolveProjectionUserKey(userId)
        : second.resolveProjectionUserKey(userId),
  );

  try {
    await expect(
      createBlobAttachmentServiceFixture({
        api: {
          ...multipart,
          bindBlobAttachment: async () => {
            bindAttempts += 1;
            recordedFailure = { ...STALE_ACCESS_FAILURE, report: () => {} };
            return null;
          },
          getDocumentWriterProjection: async () => {
            projectionFetches += 1;
            return projectionFetches === 1
              ? first.writerProjection
              : second.writerProjection;
          },
          getRequestFailure: ({ method, path }) =>
            method === "POST" && path === `/blobs/${blobId}/attachment-bindings`
              ? recordedFailure
              : null,
        },
        encapsulationSecretKey: first.secretKey,
        execSql,
      }).uploadDocumentAttachment({
        author: first.author,
        blobId,
        bytes: new Uint8Array([4, 5]) as BlobBytes,
        documentId: first.writerProjection.documentId,
        expectedBindingId: null,
        resolveProjectionUserKey,
        slotId: "photo",
        verifiedDocumentVersion: checkedDocumentVersion,
      }),
    ).rejects.toMatchObject({
      code: "object_mismatch",
      message:
        "Blob attachment upload document organization changed across projection refresh",
      name: "KeyingVerificationError",
    });
    expect(bindAttempts).toBe(1);
  } finally {
    close();
  }
});

test("detachDocumentAttachment retries on 409 attachment_access_state_stale after evicting projection", async () => {
  const { author, resolveProjectionUserKey, secretKey, writerProjection } =
    await createMaterializedSyncFixture();
  const blobId = crypto.randomUUID();
  const bindingId = crypto.randomUUID();
  const evicted: string[] = [];
  const reported: string[] = [];
  let detachAttempts = 0;
  let projectionFetches = 0;
  let recordedFailure:
    | (typeof STALE_ACCESS_FAILURE & { readonly report: () => void })
    | null = null;
  const { close, execSql } = await createTestExecSql(`detach-stale-${blobId}`);

  try {
    const detached = await createBlobAttachmentServiceFixture({
      api: {
        ...createMultipartBlobStageFixture(),
        bindBlobAttachment: async () => null,
        detachBlobAttachment: async (requestBlobId, requestBindingId) => {
          detachAttempts += 1;
          if (detachAttempts === 1) {
            recordedFailure = {
              ...STALE_ACCESS_FAILURE,
              report: () => reported.push(STALE_ACCESS_FAILURE.message),
            };
            return null;
          }
          return {
            bindingId: requestBindingId,
            blobId: requestBlobId,
            documentId: writerProjection.documentId,
            slotId: "photo",
          };
        },
        evictDocumentWriterProjection: (documentId) => {
          evicted.push(documentId);
        },
        getDocumentWriterProjection: async () => {
          projectionFetches += 1;
          return writerProjection;
        },
        getRequestFailure: ({ method, path }) =>
          method === "POST" &&
          path === `/blobs/${blobId}/attachment-bindings/${bindingId}/detach`
            ? recordedFailure
            : null,
      },
      encapsulationSecretKey: secretKey,
      execSql,
    }).detachDocumentAttachment({
      author,
      bindingId,
      blobId,
      documentId: writerProjection.documentId,
      documentVersionVector: "checked",
      resolveProjectionUserKey,
      slotId: "photo",
      writerProjection,
    });

    expect(detached?.response.bindingId).toBe(bindingId);
    expect(detachAttempts).toBe(2);
    expect(projectionFetches).toBe(1);
    expect(evicted).toEqual([writerProjection.documentId]);
    expect(reported).toEqual([]);
  } finally {
    close();
  }
});

test("detachDocumentAttachment fails closed if a stale-access projection refresh switches organizations", async () => {
  const first = await createMaterializedSyncFixture({
    organizationId: "org-1",
    userId: "user-1",
  });
  const second = await createMaterializedSyncFixture({
    documentId: first.writerProjection.documentId,
    organizationId: "org-2",
    userId: "user-2",
  });
  const blobId = crypto.randomUUID();
  const bindingId = crypto.randomUUID();
  let detachAttempts = 0;
  let recordedFailure:
    | (typeof STALE_ACCESS_FAILURE & { readonly report: () => void })
    | null = null;
  const { close, execSql } = await createTestExecSql(
    `detach-stale-org-${blobId}`,
  );
  const resolveProjectionUserKey = createTestTrustedUserIdentityLookupResolver(
    async (userId: string) =>
      userId === first.author.signerUserId
        ? first.resolveProjectionUserKey(userId)
        : second.resolveProjectionUserKey(userId),
  );

  try {
    await expect(
      createBlobAttachmentServiceFixture({
        api: {
          ...createMultipartBlobStageFixture(),
          bindBlobAttachment: async () => null,
          detachBlobAttachment: async () => {
            detachAttempts += 1;
            recordedFailure = { ...STALE_ACCESS_FAILURE, report: () => {} };
            return null;
          },
          getDocumentWriterProjection: async () => second.writerProjection,
          getRequestFailure: ({ method, path }) =>
            method === "POST" &&
            path === `/blobs/${blobId}/attachment-bindings/${bindingId}/detach`
              ? recordedFailure
              : null,
        },
        encapsulationSecretKey: first.secretKey,
        execSql,
      }).detachDocumentAttachment({
        author: first.author,
        bindingId,
        blobId,
        documentId: first.writerProjection.documentId,
        documentVersionVector: "checked",
        resolveProjectionUserKey,
        slotId: "photo",
        writerProjection: first.writerProjection,
      }),
    ).rejects.toMatchObject({
      code: "object_mismatch",
      message:
        "Blob attachment detach document organization changed across projection refresh",
      name: "KeyingVerificationError",
    });
    expect(detachAttempts).toBe(1);
  } finally {
    close();
  }
});
