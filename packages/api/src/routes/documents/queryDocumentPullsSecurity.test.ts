import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { organizationBilling } from "@tearleads/api-shared/schema";
import { createTestUser } from "@tearleads/test-utils";
import type { QueryDocumentPullsResponse } from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import { authenticate } from "../../../test/helpers/authenticate";
import { sharedWriterDocument } from "../../../test/helpers/documentPeerOwnership";
import {
  bootstrapRoot,
  createDocument,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { getDefaultOrganizationId } from "../../../test/helpers/organizationMembership";
import { registerUser } from "../../../test/helpers/registerUser";
import { routeApp } from "../../routeApp";
import { getDefaultApiServiceRuntime } from "../../services/runtime";
import { withRequestTwoFactorStanding } from "../../utils/requestTwoFactorStanding";
import { runQueryDocumentPullsWorkflow } from "../../workflows/documents/mutations";

test("billing-disabled and two-factor-enforced organizations fail only their own items in a batch", async () => {
  const shared = await sharedWriterDocument();
  const writerPersonalRoot = await bootstrapRoot(shared.writer);
  const docPersonal = await createDocument({
    owner: shared.writer,
    root: writerPersonalRoot,
  });
  const docShared = shared.created;
  const sharedOrgId = await getDefaultOrganizationId(shared.owner.userId);

  const items = [
    {
      contentKeyEpoch: docPersonal.contentKeyEpoch,
      documentId: docPersonal.id,
      expectedLinkSetManifestHash: docPersonal.manifestHash,
      expectedTargetHash: docPersonal.targetHash,
      localVersionVector: null,
      supportsPullPagination: true as const,
    },
    {
      contentKeyEpoch: docShared.contentKeyEpoch,
      documentId: docShared.id,
      expectedLinkSetManifestHash: docShared.manifestHash,
      expectedTargetHash: docShared.targetHash,
      localVersionVector: null,
      supportsPullPagination: true as const,
    },
  ];

  // Two-factor requirement on sharedOrgId fails docShared with 403 while docPersonal succeeds.
  const twoFactorResult = await withRequestTwoFactorStanding(
    {
      twoFactorRequiredOrganizationIds: [sharedOrgId],
      twoFactorVerified: false,
    },
    () =>
      runQueryDocumentPullsWorkflow(
        db,
        {
          fingerprint: shared.writer.fingerprint,
          request: { items },
          userId: shared.writer.userId,
        },
        getDefaultApiServiceRuntime().documentSyncCursorHmacKey,
      ),
  );
  expect(twoFactorResult.results[0]).toMatchObject({
    documentId: docPersonal.id,
    sync: { documentId: docPersonal.id },
  });
  expect(twoFactorResult.results[1]).toEqual({
    documentId: docShared.id,
    failure: {
      body: {
        code: "organization_two_factor_required",
        error: expect.any(String),
        organizationId: sharedOrgId,
      },
      status: 403,
    },
  });
});

test("billing-deleting organization fails only its own items with 402 in a batch", async () => {
  const shared = await sharedWriterDocument();
  const writerPersonalRoot = await bootstrapRoot(shared.writer);
  const docPersonal = await createDocument({
    owner: shared.writer,
    root: writerPersonalRoot,
  });
  const docShared = shared.created;
  const sharedOrgId = await getDefaultOrganizationId(shared.owner.userId);
  const items = [
    {
      contentKeyEpoch: docPersonal.contentKeyEpoch,
      documentId: docPersonal.id,
      expectedLinkSetManifestHash: docPersonal.manifestHash,
      expectedTargetHash: docPersonal.targetHash,
      localVersionVector: null,
      supportsPullPagination: true as const,
    },
    {
      contentKeyEpoch: docShared.contentKeyEpoch,
      documentId: docShared.id,
      expectedLinkSetManifestHash: docShared.manifestHash,
      expectedTargetHash: docShared.targetHash,
      localVersionVector: null,
      supportsPullPagination: true as const,
    },
  ];

  await db
    .update(organizationBilling)
    .set({ status: "deleting" })
    .where(eq(organizationBilling.organizationId, sharedOrgId));
  const billingResp = await routeApp.request("/documents/pulls/query", {
    body: JSON.stringify({ items }),
    headers: {
      Authorization: `Bearer ${shared.writer.token}`,
      "Content-Type": "application/json",
    },
    method: "POST",
  });
  expect(billingResp.status).toBe(200);
  const billingBody = (await billingResp.json()) as QueryDocumentPullsResponse;
  expect(billingBody.results[0]).toMatchObject({
    documentId: docPersonal.id,
    sync: { documentId: docPersonal.id },
  });
  expect(billingBody.results[1]).toEqual({
    documentId: docShared.id,
    failure: {
      body: {
        error: "Organization sync is not active",
        organizationId: sharedOrgId,
        reason: "billing_inactive",
      },
      status: 402,
    },
  });
});

test("an unregistered or revoked signer fingerprint refuses every item in the batch with 403", async () => {
  const owner = createTestUser();
  await registerUser(owner);
  await authenticate(owner);
  const root = await bootstrapRoot(owner);
  const docA = await createDocument({ owner, root });
  const docB = await createDocument({ owner, root });

  const result = await runQueryDocumentPullsWorkflow(
    db,
    {
      fingerprint: "0".repeat(64),
      request: {
        items: [
          {
            contentKeyEpoch: docA.contentKeyEpoch,
            documentId: docA.id,
            expectedLinkSetManifestHash: docA.manifestHash,
            expectedTargetHash: docA.targetHash,
            localVersionVector: null,
            supportsPullPagination: true,
          },
          {
            contentKeyEpoch: docB.contentKeyEpoch,
            documentId: docB.id,
            expectedLinkSetManifestHash: docB.manifestHash,
            expectedTargetHash: docB.targetHash,
            localVersionVector: null,
            supportsPullPagination: true,
          },
        ],
      },
      userId: owner.userId,
    },
    getDefaultApiServiceRuntime().documentSyncCursorHmacKey,
  );
  expect(result.results).toEqual([
    {
      documentId: docA.id,
      failure: { body: { error: expect.any(String) }, status: 403 },
    },
    {
      documentId: docB.id,
      failure: { body: { error: expect.any(String) }, status: 403 },
    },
  ]);
});
