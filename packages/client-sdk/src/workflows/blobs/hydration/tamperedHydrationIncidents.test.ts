import { expect, test } from "bun:test";
import { bytesToHex, KeyingVerificationError } from "@tearleads/crypto";
import { createBlobAttachmentServiceFixture } from "../../../../test/helpers/workflows/blobAttachmentServiceFixture";
import {
  createBlobBytesResponse,
  createFixtureBinding,
  createSingleAttachmentHydrationApi,
  createUploadedAttachmentFixture,
} from "../../../../test/helpers/workflows/blobHydration";

test("tampered blob ciphertext, targetHash, and blobAccessManifestHash fail closed and report security incidents", async () => {
  const fixture = await createUploadedAttachmentFixture();
  try {
    const tamperedCiphertext = fixture.stagedBlob.encryptedBytes.slice();
    const lastIndex = tamperedCiphertext.length - 1;
    if (lastIndex >= 0) {
      tamperedCiphertext[lastIndex] =
        (tamperedCiphertext[lastIndex] ?? 0) ^ 0xff;
    }
    const tamperedSha256 = bytesToHex(
      new Uint8Array(await crypto.subtle.digest("SHA-256", tamperedCiphertext)),
    );

    const ciphertextIncidents: unknown[] = [];
    const hydratedCiphertext = await createBlobAttachmentServiceFixture({
      api: createSingleAttachmentHydrationApi(fixture, async (blobId) =>
        createBlobBytesResponse({
          blobId,
          encryptedBytes: tamperedCiphertext,
          sha256: tamperedSha256,
        }),
      ),
      encapsulationSecretKey: fixture.secretKey,
      execSql: fixture.execSql,
      reportSecurityIncident: async (err) => {
        ciphertextIncidents.push(err);
      },
    }).hydrateDocumentAttachmentBlobs({
      attachments: [fixture.attachment],
      documentId: fixture.writerProjection.documentId,
      resolveProjectionUserKey: fixture.resolveProjectionUserKey,
    });
    expect(hydratedCiphertext).toEqual([]);
    expect(ciphertextIncidents).toHaveLength(1);
    expect(ciphertextIncidents[0]).toBeInstanceOf(KeyingVerificationError);

    const baseBinding = createFixtureBinding(fixture);
    const targetHashIncidents: unknown[] = [];
    const hydratedTargetHash = await createBlobAttachmentServiceFixture({
      api: {
        ...createSingleAttachmentHydrationApi(fixture, async (blobId) =>
          createBlobBytesResponse({
            blobId,
            encryptedBytes: fixture.stagedBlob.encryptedBytes,
            sha256: fixture.stagedBlob.sha256,
          }),
        ),
        listDocumentAttachments: async () => [
          {
            ...baseBinding,
            contentKeyBundle: {
              ...baseBinding.contentKeyBundle,
              targetHash: "0".repeat(64),
            },
          },
        ],
      },
      encapsulationSecretKey: fixture.secretKey,
      execSql: fixture.execSql,
      reportSecurityIncident: async (err) => {
        targetHashIncidents.push(err);
      },
    }).hydrateDocumentAttachmentBlobs({
      attachments: [fixture.attachment],
      documentId: fixture.writerProjection.documentId,
      resolveProjectionUserKey: fixture.resolveProjectionUserKey,
    });
    expect(hydratedTargetHash).toEqual([]);
    expect(targetHashIncidents).toHaveLength(1);
    expect(targetHashIncidents[0]).toBeInstanceOf(KeyingVerificationError);

    const manifestHashIncidents: unknown[] = [];
    const hydratedManifestHash = await createBlobAttachmentServiceFixture({
      api: {
        ...createSingleAttachmentHydrationApi(fixture, async (blobId) =>
          createBlobBytesResponse({
            blobId,
            encryptedBytes: fixture.stagedBlob.encryptedBytes,
            sha256: fixture.stagedBlob.sha256,
          }),
        ),
        listDocumentAttachments: async () => [
          {
            ...baseBinding,
            blobKekTargets: {
              ...baseBinding.blobKekTargets,
              blobAccessManifestHash: "f".repeat(64),
            },
          },
        ],
      },
      encapsulationSecretKey: fixture.secretKey,
      execSql: fixture.execSql,
      reportSecurityIncident: async (err) => {
        manifestHashIncidents.push(err);
      },
    }).hydrateDocumentAttachmentBlobs({
      attachments: [fixture.attachment],
      documentId: fixture.writerProjection.documentId,
      resolveProjectionUserKey: fixture.resolveProjectionUserKey,
    });
    expect(hydratedManifestHash).toEqual([]);
    expect(manifestHashIncidents).toHaveLength(1);
    expect(manifestHashIncidents[0]).toBeInstanceOf(KeyingVerificationError);
  } finally {
    fixture.close();
  }
}, 20_000);
