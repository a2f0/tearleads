import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { organizationBilling } from "@tearleads/api-shared/schema";
import type { QueryDocumentPullsResponse } from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import {
  buildDocumentPullQueryItem,
  createSharedAndPersonalPullBatch,
} from "../../../test/helpers/documents/pullQueryFixtures";
import { postDocumentPullsQuery } from "../../../test/helpers/documents/routeFixtures";
import {
  createDocument,
  registeredRoot,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { getDefaultApiServiceRuntime } from "../../services/runtime";
import { withRequestTwoFactorStanding } from "../../utils/requestTwoFactorStanding";
import { runQueryDocumentPullsWorkflow } from "../../workflows/documents/mutations";

test("billing-disabled and two-factor-enforced organizations fail only their own items in a batch", async () => {
  const { docPersonal, docShared, items, shared, sharedOrgId } =
    await createSharedAndPersonalPullBatch();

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
  const { docPersonal, docShared, items, shared, sharedOrgId } =
    await createSharedAndPersonalPullBatch();

  await db
    .update(organizationBilling)
    .set({ status: "deleting" })
    .where(eq(organizationBilling.organizationId, sharedOrgId));
  const billingResp = await postDocumentPullsQuery(shared.writer.token, {
    items,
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
  const { owner, root } = await registeredRoot();
  const docA = await createDocument({ owner, root });
  const docB = await createDocument({ owner, root });

  const result = await runQueryDocumentPullsWorkflow(
    db,
    {
      fingerprint: "0".repeat(64),
      request: {
        items: [
          buildDocumentPullQueryItem(docA),
          buildDocumentPullQueryItem(docB),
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
