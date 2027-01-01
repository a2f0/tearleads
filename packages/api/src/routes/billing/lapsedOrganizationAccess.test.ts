import { expect, test } from "bun:test";
import {
  CONTENT_RECORD_ENCRYPTION_SUITE,
  computeContentRecordNonceDomainHash,
  computeDocumentContentRecordMetadataHash,
} from "@tearleads/crypto";
import {
  createDocument as createLoroDocument,
  emptyVersionVector,
  encodeVersionVector,
  exportUpdatesSince,
  getUpdateVersionVectors,
} from "@tearleads/loro";
import { createTestUser, type TestUser } from "@tearleads/test-utils";
import type { DocumentSyncRequest } from "@tearleads/validators/request";
import {
  type DocumentCreateResponse,
  isDocumentSyncResponse,
  isOrganizationReadModelResponse,
} from "@tearleads/validators/response";
import { authenticate } from "../../../test/helpers/authenticate";
import {
  requestBillingRoute,
  updateOrganizationBillingRow,
} from "../../../test/helpers/billing/billingRouteFixtures";
import { signWithDocumentEnvelope } from "../../../test/helpers/documents/documentEnvelopeFixture";
import {
  asVerifiedContainerManifest,
  bootstrapRoot,
  createDocument,
  type StoredRootFixture,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { setTestOrganizationBillingLocal } from "../../../test/helpers/organizations/organizationBilling";
import {
  registerAndAuthenticateWithOrganization,
  registerUser,
} from "../../../test/helpers/registerUser";
import { routeApp } from "../../routeApp";

async function expectBillingInactive(
  response: Response,
  organizationId: string,
) {
  expect(response.status).toBe(402);
  expect(await response.json()).toEqual({
    error: "Organization sync is not active",
    organizationId,
    reason: "billing_inactive",
  });
}

async function createSyncedDocumentFixture() {
  const owner = createTestUser();
  await registerUser(owner);
  await authenticate(owner);
  const root = await bootstrapRoot(owner);
  const created = await createDocument({ owner, root });
  const request = await createSignedDocumentSyncRequest({
    created,
    owner,
    root,
  });
  const organizationId = asVerifiedContainerManifest(root.bundle).state
    .organizationId;
  return { created, organizationId, owner, request };
}

async function createSignedDocumentSyncRequest(input: {
  readonly created: DocumentCreateResponse;
  readonly owner: TestUser;
  readonly root: StoredRootFixture;
}): Promise<DocumentSyncRequest> {
  const updateId = crypto.randomUUID();
  const document = await createLoroDocument(`lapsed-sync-${updateId}`);
  const partialStartVersionVector = encodeVersionVector(document);
  document.getText("text").update(`lapsed sync update ${updateId}`);
  const vectors = getUpdateVersionVectors(
    exportUpdatesSince(document, partialStartVersionVector),
  );
  const plaintextHash = `plaintext-hash:${updateId}`;
  const organizationId = asVerifiedContainerManifest(input.root.bundle).state
    .organizationId;
  const { encryptedData, writeHeader } = await signWithDocumentEnvelope(
    `encrypted-lapsed-sync-update:${updateId}`,
    {
      version: 1,
      dependencyManifestHashes: [input.root.bundle.manifestHash],
      organizationId,
      objectKind: "document",
      objectId: input.created.id,
      accessManifestHash: input.created.manifestHash,
      contentKeyEpoch: input.created.contentKeyEpoch,
      targetHash: input.created.targetHash,
      encryptionSuite: CONTENT_RECORD_ENCRYPTION_SUITE,
      contentRecordId: updateId,
      nonceDomainHash: await computeContentRecordNonceDomainHash({
        version: 1,
        organizationId,
        objectKind: "document",
        objectId: input.created.id,
        contentKeyEpoch: input.created.contentKeyEpoch,
        encryptionSuite: CONTENT_RECORD_ENCRYPTION_SUITE,
        contentRecordId: updateId,
      }),
      metadataHash: await computeDocumentContentRecordMetadataHash({
        dependencyVersionVector: emptyVersionVector(),
        documentId: input.created.id,
        partialEndVersionVector: vectors.partialEndVersionVector,
        partialStartVersionVector: vectors.partialStartVersionVector,
        plaintextHash,
        updateId,
      }),
      writerUserId: input.owner.userId,
      writerDeviceId: "test-device",
      writerKeyFingerprint: input.owner.fingerprint,
      signedAt: "2026-04-27T12:00:00.000Z",
    },
    input.owner.signing.signingPrivateKey,
  );

  return {
    contentKeyEpoch: input.created.contentKeyEpoch,
    expectedLinkSetManifestHash: input.created.manifestHash,
    expectedTargetHash: input.created.targetHash,
    authorizingContainerPathRefs: [
      [
        {
          containerId: input.root.kekState.containerId,
          manifestHash: input.root.bundle.manifestHash,
        },
      ],
    ],
    localVersionVector: null,
    outgoingUpdates: [
      {
        dependencyVersionVector: emptyVersionVector(),
        encryptedData,
        id: updateId,
        partialStartVersionVector: vectors.partialStartVersionVector,
        partialEndVersionVector: vectors.partialEndVersionVector,
        plaintextHash,
        writeHeader: writeHeader as unknown as Record<string, unknown>,
      },
    ],
    supportsPullPagination: true,
  };
}

test("lapsed organizations can read organization data but cannot change org profile", async () => {
  const actor = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(actor);
  await setTestOrganizationBillingLocal(organizationId);

  const readResponse = await requestBillingRoute(
    routeApp,
    `/organizations/${organizationId}/read-model`,
    { method: "GET", user: actor },
  );

  expect(readResponse.status).toBe(200);
  const readBody: unknown = await readResponse.json();
  expect(
    isOrganizationReadModelResponse(readBody) &&
      readBody.mode === "snapshot" &&
      readBody.lanes.directory.organizationId === organizationId,
  ).toBe(true);

  const writeResponse = await requestBillingRoute(
    routeApp,
    `/organizations/${organizationId}/profile`,
    { body: { profileDocumentId: null }, method: "PUT", user: actor },
  );
  await expectBillingInactive(writeResponse, organizationId);
});

test("lapsed organizations can pull document sync but cannot push updates", async () => {
  const { created, organizationId, owner, request } =
    await createSyncedDocumentFixture();
  await setTestOrganizationBillingLocal(organizationId);

  const readOnlyResponse = await requestBillingRoute(
    routeApp,
    `/documents/${created.id}/sync`,
    {
      body: {
        contentKeyEpoch: created.contentKeyEpoch,
        expectedLinkSetManifestHash: created.manifestHash,
        expectedTargetHash: created.targetHash,
        localVersionVector: null,
        outgoingUpdates: [],
        supportsPullPagination: true,
      } satisfies DocumentSyncRequest,
      method: "POST",
      user: owner,
    },
  );

  expect(readOnlyResponse.status).toBe(200);
  expect(isDocumentSyncResponse(await readOnlyResponse.json())).toBe(true);

  const writeResponse = await requestBillingRoute(
    routeApp,
    `/documents/${created.id}/sync`,
    { body: request, method: "POST", user: owner },
  );
  await expectBillingInactive(writeResponse, organizationId);
}, 10_000);

test("document sync rejects pulls and pushes while organization deletion is in progress", async () => {
  const { created, organizationId, owner, request } =
    await createSyncedDocumentFixture();
  await updateOrganizationBillingRow(organizationId, {
    purgeStartedAt: new Date(),
    status: "deleting",
  });

  for (const outgoingUpdates of [[], request.outgoingUpdates]) {
    const response = await requestBillingRoute(
      routeApp,
      `/documents/${created.id}/sync`,
      { body: { ...request, outgoingUpdates }, method: "POST", user: owner },
    );
    await expectBillingInactive(response, organizationId);
  }
}, 10_000);
