import { expect, test } from "bun:test";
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
