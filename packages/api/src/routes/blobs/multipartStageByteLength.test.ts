import { expect, mock, test } from "bun:test";
import {
  blobAuditObjects,
  blobContentWriteHeaders,
  blobStages,
  blobs,
} from "@tearleads/api-shared/schema";
import { CONTENT_RECORD_ENCRYPTION_SUITE } from "@tearleads/crypto";
import { MAX_BLOB_ENCRYPTED_BYTES } from "@tearleads/validators/util";
import { eq } from "drizzle-orm";
import { createBlobStageOwner } from "../../../test/helpers/blobs/blobStageOwner";
import { declaredFirstPart } from "../../../test/helpers/blobs/blobStageParts";
import { blobStageStorageKey } from "../../../test/helpers/blobs/maintenanceFixtures";
import {
  createMultipartRouteApp,
  postMultipartStageRoute,
} from "../../../test/helpers/blobs/multipartStageFixtures";
import { createServiceTestRuntime } from "../../../test/helpers/serviceRuntime";
import { loadOrganizationsDataUsage } from "../../workflows/organizations/dataUsage";

const TWO_GIB = 2 * 1024 * 1024 * 1024;
const firstParts = declaredFirstPart(5 * 1024 * 1024);

test.each([TWO_GIB, MAX_BLOB_ENCRYPTED_BYTES])(
  "multipart stage persists and reads back byteLength %d past int4 max",
  async (byteLength) => {
    const { userId, organizationId } = await createBlobStageOwner();
    const runtime = createServiceTestRuntime();
    const app = createMultipartRouteApp(userId, runtime);

    const initiateResponse = await postMultipartStageRoute(app, {
      byteLength,
      firstParts,
      organizationId,
      sha256: "a".repeat(64),
    });
    expect(initiateResponse.status).toBe(200);
    const initiated = (await initiateResponse.json()) as {
      byteLength: number;
      stageId: string;
    };
    expect(initiated.byteLength).toBe(byteLength);

    try {
      const statusResponse = await app.request(
        `/blobs/stages/multipart/${initiated.stageId}`,
      );
      expect(statusResponse.status).toBe(200);
      await expect(statusResponse.json()).resolves.toMatchObject({
        byteLength,
        stageId: initiated.stageId,
      });
    } finally {
      await runtime.db
        .delete(blobStages)
        .where(eq(blobStages.id, initiated.stageId));
    }
  },
);

test("multipart stage rejects byteLength above MAX_BLOB_ENCRYPTED_BYTES before object-store I/O", async () => {
  const { userId, organizationId } = await createBlobStageOwner();
  const runtime = createServiceTestRuntime();
  const createUpload = mock(runtime.blobObjectStore.createMultipartUpload);
  runtime.blobObjectStore = {
    ...runtime.blobObjectStore,
    createMultipartUpload: createUpload,
  };
  const app = createMultipartRouteApp(userId, runtime);

  const response = await postMultipartStageRoute(app, {
    byteLength: MAX_BLOB_ENCRYPTED_BYTES + 1,
    firstParts,
    organizationId,
    sha256: "a".repeat(64),
  });
  expect(response.status).toBe(400);
  await expect(response.json()).resolves.toEqual({ error: "Invalid request" });
  expect(createUpload).not.toHaveBeenCalled();
});

test("blobs, blob_audit_objects, and data usage handle bigint byte_length boundaries", async () => {
  const { userId, organizationId } = await createBlobStageOwner();
  const runtime = createServiceTestRuntime();
  const firstBlobId = crypto.randomUUID();
  const secondBlobId = crypto.randomUUID();

  try {
    await runtime.db.insert(blobs).values([
      {
        byteLength: TWO_GIB,
        id: firstBlobId,
        sha256: "b".repeat(64),
        storageKey: blobStageStorageKey(organizationId, firstBlobId),
      },
      {
        byteLength: MAX_BLOB_ENCRYPTED_BYTES,
        id: secondBlobId,
        sha256: "c".repeat(64),
        storageKey: blobStageStorageKey(organizationId, secondBlobId),
      },
    ]);
    await runtime.db.insert(blobAuditObjects).values({
      blobId: secondBlobId,
      byteLength: MAX_BLOB_ENCRYPTED_BYTES,
      historicalBytesRetained: false,
      liveStorageKey: blobStageStorageKey(organizationId, secondBlobId),
      organizationId,
      retentionMode: "live_only",
      sha256: "c".repeat(64),
    });
    await runtime.db.insert(blobContentWriteHeaders).values(
      [firstBlobId, secondBlobId].map((blobId) => {
        const recordId = crypto.randomUUID();
        const contentRecordId = `${blobId}:record`;
        return {
          authorization: {
            activeBindingIds: [],
            blobAccessManifestHash: `${blobId}:manifest`,
            blobId,
            blobKeyTargetHash: `${blobId}:target`,
            documentManifestHashes: [],
            linkedContainerKeyEpochIds: [],
            linkedContainerManifestHashes: [],
            organizationId,
            targets: [],
          },
          blobId,
          contentKeyEpoch: 1,
          contentRecordId,
          header: {
            accessManifestHash: `${blobId}:manifest`,
            ciphertextHash: `${blobId}:ciphertext`,
            contentKeyEpoch: 1,
            contentRecordId,
            dependencyManifestHashes: [],
            encryptionSuite: CONTENT_RECORD_ENCRYPTION_SUITE,
            metadataHash: `${blobId}:metadata`,
            nonceDomainHash: `${blobId}:nonce`,
            objectId: blobId,
            objectKind: "blob" as const,
            organizationId,
            signature: `${blobId}:signature`,
            signedAt: "2026-05-12T12:00:00.000Z",
            targetHash: `${blobId}:target`,
            version: 1 as const,
            writerDeviceId: "test-device",
            writerKeyFingerprint: "test-writer-key",
            writerUserId: userId,
          },
          headerHash: `${blobId}:header`,
          nonceDomainHash: `${blobId}:nonce`,
          organizationId,
          recordId,
        };
      }),
    );

    const [storedBlob] = await runtime.db
      .select({ byteLength: blobs.byteLength })
      .from(blobs)
      .where(eq(blobs.id, secondBlobId));
    expect(storedBlob?.byteLength).toBe(MAX_BLOB_ENCRYPTED_BYTES);

    const [storedAudit] = await runtime.db
      .select({ byteLength: blobAuditObjects.byteLength })
      .from(blobAuditObjects)
      .where(eq(blobAuditObjects.blobId, secondBlobId));
    expect(storedAudit?.byteLength).toBe(MAX_BLOB_ENCRYPTED_BYTES);

    const usage = (
      await loadOrganizationsDataUsage(runtime.db, [organizationId])
    ).get(organizationId);
    expect(usage?.blobs).toEqual({
      blobCount: 2,
      byteLength: TWO_GIB + MAX_BLOB_ENCRYPTED_BYTES,
    });

    const expectCheckFailure = async (
      operation: PromiseLike<unknown>,
      constraint: string,
    ) => {
      try {
        await operation;
      } catch (error) {
        const cause =
          error instanceof Error && "cause" in error ? error.cause : undefined;
        const message = [
          error instanceof Error ? error.message : String(error),
          cause instanceof Error ? cause.message : "",
          typeof cause === "object" &&
          cause !== null &&
          "constraint" in cause &&
          typeof cause.constraint === "string"
            ? cause.constraint
            : "",
        ].join(" ");
        expect(message).toContain(constraint);
        return;
      }
      throw new Error(`Expected ${constraint} check constraint violation`);
    };

    const outOfRangeBlobId = crypto.randomUUID();
    await expectCheckFailure(
      runtime.db.insert(blobs).values({
        byteLength: MAX_BLOB_ENCRYPTED_BYTES + 1,
        id: outOfRangeBlobId,
        sha256: "d".repeat(64),
        storageKey: blobStageStorageKey(organizationId, outOfRangeBlobId),
      }),
      "blobs_byte_length_range",
    );
    await expectCheckFailure(
      runtime.db.insert(blobStages).values({
        byteLength: MAX_BLOB_ENCRYPTED_BYTES + 1,
        expiresAt: new Date(Date.now() + 60_000),
        id: outOfRangeBlobId,
        organizationId,
        ownerUserId: userId,
        sha256: "d".repeat(64),
        storageKey: blobStageStorageKey(organizationId, outOfRangeBlobId),
        uploadId: "upload-out-of-range",
      }),
      "blob_stages_byte_length_range",
    );
    await expectCheckFailure(
      runtime.db.insert(blobAuditObjects).values({
        blobId: outOfRangeBlobId,
        byteLength: MAX_BLOB_ENCRYPTED_BYTES + 1,
        historicalBytesRetained: false,
        liveStorageKey: null,
        organizationId,
        retentionMode: "live_only",
        sha256: "d".repeat(64),
      }),
      "blob_audit_objects_byte_length_range",
    );
  } finally {
    await runtime.db
      .delete(blobContentWriteHeaders)
      .where(eq(blobContentWriteHeaders.organizationId, organizationId));
    await runtime.db
      .delete(blobAuditObjects)
      .where(eq(blobAuditObjects.organizationId, organizationId));
    await runtime.db.delete(blobs).where(eq(blobs.id, firstBlobId));
    await runtime.db.delete(blobs).where(eq(blobs.id, secondBlobId));
  }
});
