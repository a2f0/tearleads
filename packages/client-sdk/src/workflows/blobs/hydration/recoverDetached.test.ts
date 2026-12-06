import { expect, test } from "bun:test";
import {
  BLOB_CHUNK_SIZE_BYTES,
  blobContentMetadataHash,
  computeBlobChunkCount,
} from "@tearleads/crypto";
import { createBlobAttachmentServiceFixture } from "../../../../test/helpers/workflows/blobAttachmentServiceFixture";
import {
  createBlobBytesResponse,
  createFixtureBinding,
  createUploadedAttachmentFixture,
} from "../../../../test/helpers/workflows/blobHydration";
import { attachmentContentSha256 } from "../../../data/blobs/attachmentContentIdentity";
import type { SecurityIncidentContext } from "../../../data/shared/securityIncidents";
import { recoverDetachedDocumentAttachmentBlobsFromService } from "../blobAttachmentService";

test("recoverDetachedDocumentAttachmentBlobs recovers verified matching plaintext", async () => {
  const fixture = await createUploadedAttachmentFixture();
  const recoverable = {
    ...createFixtureBinding(fixture),
    detachedAt: "2026-06-01T00:00:00.000Z",
  };
  const service = createBlobAttachmentServiceFixture({
    api: {
      getDocumentWriterProjection: async () => fixture.writerProjection,
      getRecoverableDocumentAttachmentBytes: async (_documentId, blobId) =>
        createBlobBytesResponse({
          blobId,
          encryptedBytes: fixture.stagedBlob.encryptedBytes,
          sha256: fixture.stagedBlob.sha256,
        }),
      listRecoverableDocumentAttachments: async () => [recoverable],
    },
    encapsulationSecretKey: fixture.secretKey,
    execSql: fixture.execSql,
  });

  const recovered = await recoverDetachedDocumentAttachmentBlobsFromService(
    service,
    {
      attachments: [fixture.attachment],
      documentId: fixture.writerProjection.documentId,
      resolveProjectionUserKey: fixture.resolveProjectionUserKey,
    },
  );

  expect(recovered).toHaveLength(1);
  expect(recovered[0]?.attachment).toEqual(fixture.attachment);
  expect(Array.from(recovered[0]?.bytes ?? [])).toEqual(
    Array.from(fixture.bytes),
  );
});

test("recoverDetachedDocumentAttachmentBlobs rejects substituted plaintext that fails target contentSha256", async () => {
  const fixture = await createUploadedAttachmentFixture();
  const recoverable = {
    ...createFixtureBinding(fixture),
    detachedAt: "2026-06-01T00:00:00.000Z",
  };
  const service = createBlobAttachmentServiceFixture({
    api: {
      getDocumentWriterProjection: async () => fixture.writerProjection,
      getRecoverableDocumentAttachmentBytes: async (_documentId, blobId) =>
        createBlobBytesResponse({
          blobId,
          encryptedBytes: fixture.stagedBlob.encryptedBytes,
          sha256: fixture.stagedBlob.sha256,
        }),
      listRecoverableDocumentAttachments: async () => [recoverable],
    },
    encapsulationSecretKey: fixture.secretKey,
    execSql: fixture.execSql,
  });

  // Target expects different plaintext digest than the decrypted candidate.
  const otherDigest = await attachmentContentSha256(
    new Uint8Array(fixture.bytes.byteLength),
  );
  const recovered = await recoverDetachedDocumentAttachmentBlobsFromService(
    service,
    {
      attachments: [{ ...fixture.attachment, contentSha256: otherDigest }],
      documentId: fixture.writerProjection.documentId,
      resolveProjectionUserKey: fixture.resolveProjectionUserKey,
    },
  );

  expect(recovered).toEqual([]);
});

test("recoverDetachedDocumentAttachmentBlobs reports a security incident on tampered write headers", async () => {
  const fixture = await createUploadedAttachmentFixture();
  const binding = createFixtureBinding(fixture);
  const incidents: SecurityIncidentContext[] = [];
  const service = createBlobAttachmentServiceFixture({
    api: {
      getDocumentWriterProjection: async () => fixture.writerProjection,
      getRecoverableDocumentAttachmentBytes: async (_documentId, blobId) =>
        createBlobBytesResponse({
          blobId,
          encryptedBytes: fixture.stagedBlob.encryptedBytes,
          sha256: fixture.stagedBlob.sha256,
        }),
      listRecoverableDocumentAttachments: async () => [
        {
          ...binding,
          detachedAt: "2026-06-01T00:00:00.000Z",
          writeHeader: {
            ...binding.writeHeader,
            ciphertextHash: "0".repeat(64),
          },
        },
      ],
    },
    encapsulationSecretKey: fixture.secretKey,
    execSql: fixture.execSql,
    reportSecurityIncident: async (_error, context) => {
      incidents.push(context);
    },
  });

  const recovered = await recoverDetachedDocumentAttachmentBlobsFromService(
    service,
    {
      attachments: [fixture.attachment],
      documentId: fixture.writerProjection.documentId,
      resolveProjectionUserKey: fixture.resolveProjectionUserKey,
    },
  );

  expect(recovered).toEqual([]);
  expect(incidents.length).toBe(1);
  expect(incidents[0]?.operation).toBe("recover_detached_attachment");
});

test("recoverDetachedDocumentAttachmentBlobs skips oversized candidates before buffering and recovers a valid sibling", async () => {
  const fixture = await createUploadedAttachmentFixture();
  const genuine = {
    ...createFixtureBinding(fixture),
    detachedAt: "2026-06-01T00:00:00.000Z",
  };
  const oversizedBlobId = "99999999-9999-4999-8999-999999999999";
  const oversizedMetadataHash = await blobContentMetadataHash({
    blobId: oversizedBlobId,
    byteLength: fixture.attachment.byteLength,
    chunkCount: computeBlobChunkCount(
      fixture.attachment.byteLength,
      BLOB_CHUNK_SIZE_BYTES,
    ),
    chunkSize: BLOB_CHUNK_SIZE_BYTES,
    contentKeyEpoch: genuine.contentKeyBundle.contentKeyEpoch,
  });
  const oversized = {
    ...genuine,
    bindingId: "88888888-8888-4888-8888-888888888888",
    blobId: oversizedBlobId,
    detachedAt: "2026-06-01T01:00:00.000Z",
    writeHeader: {
      ...genuine.writeHeader,
      metadataHash: oversizedMetadataHash,
    },
  };
  let oversizedStreamPulled = false;
  let oversizedStreamCancelled = false;
  let observedMaxEncryptedByteLength: number | undefined;
  const service = createBlobAttachmentServiceFixture({
    api: {
      supportsBoundedAttachmentReads: true,
      getDocumentWriterProjection: async () => fixture.writerProjection,
      getRecoverableDocumentAttachmentBytes: async (
        _documentId,
        blobId,
        options,
      ) => {
        observedMaxEncryptedByteLength = options?.maxEncryptedByteLength;
        if (blobId === oversizedBlobId) {
          return {
            blobId,
            byteLength: (options?.maxEncryptedByteLength ?? 0) + 1024,
            encryptedBytes: new ReadableStream<Uint8Array>(
              {
                cancel() {
                  oversizedStreamCancelled = true;
                },
                pull() {
                  oversizedStreamPulled = true;
                },
              },
              { highWaterMark: 0 },
            ),
            sha256: "f".repeat(64),
          };
        }
        return createBlobBytesResponse({
          blobId,
          encryptedBytes: fixture.stagedBlob.encryptedBytes,
          sha256: fixture.stagedBlob.sha256,
        });
      },
      listRecoverableDocumentAttachments: async () => [oversized, genuine],
    },
    encapsulationSecretKey: fixture.secretKey,
    execSql: fixture.execSql,
  });

  const recovered = await recoverDetachedDocumentAttachmentBlobsFromService(
    service,
    {
      attachments: [fixture.attachment],
      documentId: fixture.writerProjection.documentId,
      resolveProjectionUserKey: fixture.resolveProjectionUserKey,
    },
  );

  expect(observedMaxEncryptedByteLength).toBeGreaterThan(0);
  expect(oversizedStreamPulled).toBe(false);
  expect(oversizedStreamCancelled).toBe(true);
  expect(recovered).toHaveLength(1);
  expect(recovered[0]?.binding.blobId).toBe(genuine.blobId);
});

test("recoverDetachedDocumentAttachmentBlobs paginates past >500 junk detached bindings and skips mismatched metadata without downloading", async () => {
  const fixture = await createUploadedAttachmentFixture();
  const genuine = {
    ...createFixtureBinding(fixture),
    detachedAt: "2026-06-01T00:00:00.000Z",
  };
  const junkCount = 550;
  const allBindings = [
    ...Array.from({ length: junkCount }, (_, index) => ({
      ...genuine,
      bindingId: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
      blobId: `10000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
      detachedAt: new Date(
        Date.UTC(2026, 5, 1, 12, 0, 0) - index * 1000,
      ).toISOString(),
      writeHeader: {
        ...genuine.writeHeader,
        metadataHash: "0".repeat(64),
      },
    })),
    genuine,
  ];
  const downloadedBlobIds: string[] = [];
  let pageCalls = 0;

  const service = createBlobAttachmentServiceFixture({
    api: {
      getDocumentWriterProjection: async () => fixture.writerProjection,
      getRecoverableDocumentAttachmentBytes: async (_documentId, blobId) => {
        downloadedBlobIds.push(blobId);
        return createBlobBytesResponse({
          blobId,
          encryptedBytes: fixture.stagedBlob.encryptedBytes,
          sha256: fixture.stagedBlob.sha256,
        });
      },
      listRecoverableDocumentAttachments: async (_documentId, options) => {
        pageCalls += 1;
        expect(options?.slotId).toBe(fixture.attachment.slotId);
        const start =
          options?.afterBindingId === undefined
            ? 0
            : allBindings.findIndex(
                (item) => item.bindingId === options.afterBindingId,
              ) + 1;
        const limit = Number(options?.limit ?? 100);
        return allBindings.slice(start, start + limit);
      },
    },
    encapsulationSecretKey: fixture.secretKey,
    execSql: fixture.execSql,
  });

  const recovered = await recoverDetachedDocumentAttachmentBlobsFromService(
    service,
    {
      attachments: [fixture.attachment],
      documentId: fixture.writerProjection.documentId,
      resolveProjectionUserKey: fixture.resolveProjectionUserKey,
    },
  );

  expect(pageCalls).toBe(6);
  expect(downloadedBlobIds).toEqual([genuine.blobId]);
  expect(recovered).toHaveLength(1);
  expect(Array.from(recovered[0]?.bytes ?? [])).toEqual(
    Array.from(fixture.bytes),
  );

  // Also prove a short page (< 100 rows, e.g. due to concurrent GC dropping
  // rows mid-request) does NOT stop pagination prematurely.
  let shortPageCalls = 0;
  const shortPageService = createBlobAttachmentServiceFixture({
    api: {
      getDocumentWriterProjection: async () => fixture.writerProjection,
      getRecoverableDocumentAttachmentBytes: async (_documentId, blobId) =>
        createBlobBytesResponse({
          blobId,
          encryptedBytes: fixture.stagedBlob.encryptedBytes,
          sha256: fixture.stagedBlob.sha256,
        }),
      listRecoverableDocumentAttachments: async (_documentId, options) => {
        shortPageCalls += 1;
        if (!options?.afterBindingId) {
          // Page 1 returns just 1 mismatched row (< 100).
          return allBindings.slice(0, 1);
        }
        if (options.afterBindingId === allBindings[0]?.bindingId) {
          // Page 2 returns the genuine match behind the short page.
          return [genuine];
        }
        return [];
      },
    },
    encapsulationSecretKey: fixture.secretKey,
    execSql: fixture.execSql,
  });
  const shortRecovered =
    await recoverDetachedDocumentAttachmentBlobsFromService(shortPageService, {
      attachments: [fixture.attachment],
      documentId: fixture.writerProjection.documentId,
      resolveProjectionUserKey: fixture.resolveProjectionUserKey,
    });
  expect(shortPageCalls).toBe(2);
  expect(shortRecovered).toHaveLength(1);
});
