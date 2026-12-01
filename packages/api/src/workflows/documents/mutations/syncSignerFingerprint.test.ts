import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { createTestUser } from "@tearleads/test-utils";
import { isDocumentCreateResponse } from "@tearleads/validators/response";
import { authenticate } from "../../../../test/helpers/authenticate";
import { withDocumentMutationArtifacts } from "../../../../test/helpers/documentAcknowledgementFixture";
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
        writeAuthorization: {
          authorizingContainerPaths: [],
          documentKekTargets: {
            epoch: 1,
            linkSetEpoch: 1,
            linkSetManifestHash:
              signedWrite.request.expectedLinkSetManifestHash,
            organizationId,
            targetHash: signedWrite.request.expectedTargetHash,
            targets: [],
          } as never,
          documentManifest: {} as never,
          principalPolicies: [],
        },
      }),
    ),
  ).rejects.toMatchObject({
    status: 403,
    message: "Document signing key is required for outgoing updates",
  });
});
