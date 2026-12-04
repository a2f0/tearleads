import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { documentUpdates } from "@tearleads/api-shared/schema";
import {
  CONTENT_RECORD_ENCRYPTION_SUITE,
  computeContentRecordNonceDomainHash,
  computeDocumentContentRecordMetadataHash,
  deviceSignerName,
  toFingerprint,
} from "@tearleads/crypto";
import {
  createDocument,
  emptyVersionVector,
  encodeVersionVector,
  exportUpdatesSince,
  getUpdateVersionVectors,
} from "@tearleads/loro";
import { createTestUser } from "@tearleads/test-utils";
import { isDocumentCreateResponse } from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import { authenticate } from "../../../../test/helpers/authenticate";
import { withDocumentMutationArtifacts } from "../../../../test/helpers/documentAcknowledgementFixture";
import { signWithDocumentEnvelope } from "../../../../test/helpers/documentEnvelopeFixture";
import { peerSpan } from "../../../../test/helpers/documentPeerOwnership";
import { createSignedDocumentSyncRequest } from "../../../../test/helpers/documentUpdateRequests";
import {
  bootstrapRoot,
  createDocumentRequest,
} from "../../../../test/helpers/keyingWriterProjectionKit";
import { getDefaultOrganizationId } from "../../../../test/helpers/organizationMembership";
import { registerUser } from "../../../../test/helpers/registerUser";
import { routeApp } from "../../../routeApp";
import { appendDocumentUpdates } from "./appendOutgoingUpdates";
import { runDocumentSyncWorkflow } from "./syncDocument";

test("read-only sync rejects mismatched signer fingerprint and outgoing updates reject null signing key", async () => {
  const owner = createTestUser();
  await registerUser(owner);
  await authenticate(owner);
  const organizationId = await getDefaultOrganizationId(owner.userId);
  const root = await bootstrapRoot(owner);
  const createRequest = await createDocumentRequest({ owner, root });
  const createRes = await routeApp.request("/documents", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${owner.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(createRequest),
  });
  expect(createRes.status).toBe(200);
  const createdBody: unknown = await createRes.json();
  if (!isDocumentCreateResponse(createdBody)) {
    throw new Error("Expected document create response");
  }
  const created = withDocumentMutationArtifacts(createRequest, createdBody);
  const signedWrite = await createSignedDocumentSyncRequest({
    created,
    declaredSpan: peerSpan("7777", 0, 1),
    owner,
    root,
  });

  const readOnlyRequest = {
    contentKeyEpoch: signedWrite.request.contentKeyEpoch,
    expectedLinkSetManifestHash:
      signedWrite.request.expectedLinkSetManifestHash,
    expectedTargetHash: signedWrite.request.expectedTargetHash,
    localVersionVector: null,
    outgoingUpdates: [],
    supportsPullPagination: true as const,
  };

  // Matching fingerprint succeeds on read-only pull.
  const okResult = await runDocumentSyncWorkflow(
    db,
    {
      documentId: created.id,
      fingerprint: owner.fingerprint,
      request: readOnlyRequest,
      userId: owner.userId,
    },
    "test-cursor-hmac-key",
  );
  expect(okResult.response.documentId).toBe(created.id);

  // Stale or mismatched fingerprint on read-only pull must fail closed with 403.
  await expect(
    runDocumentSyncWorkflow(
      db,
      {
        documentId: created.id,
        fingerprint: "0".repeat(64),
        request: readOnlyRequest,
        userId: owner.userId,
      },
      "test-cursor-hmac-key",
    ),
  ).rejects.toMatchObject({ status: 403 });

  // Non-empty outgoingUpdates with a null signingPublicKey must fail closed with 403.
  await expect(
    db.transaction((tx) =>
      appendDocumentUpdates({
        accessEpoch: 1,
        contentKeyCommitment:
          createRequest.contentKeyBundle.contentKeyCommitment,
        documentId: created.id,
        documentInsertedInTransaction: false,
        executor: tx,
        fingerprint: owner.fingerprint,
        organizationId,
        request: signedWrite.request,
        signingAuthority: { kind: "readOnly" },
        userId: owner.userId,
        writeAuthorization: null,
      }),
    ),
  ).rejects.toMatchObject({
    status: 403,
    message: "Document signing key is required for outgoing updates",
  });
});

test("device-signed sync records the device signing key fingerprint in document_updates.author_fingerprint", async () => {
  const owner = createTestUser();
  await registerUser(owner);
  await authenticate(owner);
  const organizationId = await getDefaultOrganizationId(owner.userId);
  const root = await bootstrapRoot(owner);
  const createRequest = await createDocumentRequest({ owner, root });
  const createRes = await routeApp.request("/documents", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${owner.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(createRequest),
  });
  expect(createRes.status).toBe(200);
  const createdBody: unknown = await createRes.json();
  if (!isDocumentCreateResponse(createdBody)) {
    throw new Error("Expected document create response");
  }
  const created = withDocumentMutationArtifacts(createRequest, createdBody);
  const deviceFingerprint = await toFingerprint(
    owner.device.signingKeyPair.signingPublicKey,
  );
  expect(deviceFingerprint).not.toBe(owner.fingerprint);
  if (!owner.userDeviceStateHash) {
    throw new Error("Expected genesis userDeviceStateHash");
  }

  const updateId = crypto.randomUUID();
  const doc = await createDocument(`device-sync-${updateId}`);
  const startVector = encodeVersionVector(doc);
  doc.getText("text").update("device signed write");
  const vectors = getUpdateVersionVectors(exportUpdatesSince(doc, startVector));
  const dependencyVersionVector = emptyVersionVector();
  const plaintextHash = `plaintext-hash:${updateId}`;
  const contentKeyBundle = created.contentKeyBundle;
  const nonceDomainHash = await computeContentRecordNonceDomainHash({
    contentKeyEpoch: contentKeyBundle.contentKeyEpoch,
    contentRecordId: updateId,
    encryptionSuite: CONTENT_RECORD_ENCRYPTION_SUITE,
    objectId: created.id,
    objectKind: "document",
    organizationId,
    version: 1,
  });
  const metadataHash = await computeDocumentContentRecordMetadataHash({
    dependencyVersionVector,
    documentId: created.id,
    partialEndVersionVector: vectors.partialEndVersionVector,
    partialStartVersionVector: vectors.partialStartVersionVector,
    plaintextHash,
    updateId,
  });
  const { encryptedData, writeHeader } = await signWithDocumentEnvelope(
    `device-signed-update:${updateId}`,
    {
      accessManifestHash: contentKeyBundle.linkSetManifestHash,
      contentKeyEpoch: contentKeyBundle.contentKeyEpoch,
      contentRecordId: updateId,
      dependencyManifestHashes: [root.bundle.manifestHash],
      encryptionSuite: CONTENT_RECORD_ENCRYPTION_SUITE,
      metadataHash,
      nonceDomainHash,
      objectId: created.id,
      objectKind: "document",
      organizationId,
      signedAt: "2026-04-27T12:00:00.000Z",
      targetHash: contentKeyBundle.targetHash,
      version: 1,
      writerDeviceId: deviceSignerName({
        deviceId: owner.device.deviceId,
        stateHash: owner.userDeviceStateHash,
      }),
      writerKeyFingerprint: deviceFingerprint,
      writerUserId: owner.userId,
    },
    owner.device.signingKeyPair.signingPrivateKey,
    createRequest.contentKeyBundle.contentKeyCommitment,
  );

  const syncRes = await routeApp.request(`/documents/${created.id}/sync`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${owner.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      authorizingContainerPathRefs: [
        [
          {
            containerId: root.kekState.containerId,
            manifestHash: root.bundle.manifestHash,
          },
        ],
      ],
      contentKeyEpoch: contentKeyBundle.contentKeyEpoch,
      expectedLinkSetManifestHash: contentKeyBundle.linkSetManifestHash,
      expectedTargetHash: contentKeyBundle.targetHash,
      localVersionVector: null,
      outgoingUpdates: [
        {
          dependencyVersionVector,
          encryptedData,
          id: updateId,
          partialEndVersionVector: vectors.partialEndVersionVector,
          partialStartVersionVector: vectors.partialStartVersionVector,
          plaintextHash,
          writeHeader,
        },
      ],
      supportsPullPagination: true,
    }),
  });
  expect(syncRes.status).toBe(200);

  const stored = await db
    .select({
      authorFingerprint: documentUpdates.authorFingerprint,
      id: documentUpdates.id,
    })
    .from(documentUpdates)
    .where(eq(documentUpdates.id, updateId));
  expect(stored).toEqual([
    { authorFingerprint: deviceFingerprint, id: updateId },
  ]);
});
