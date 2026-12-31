import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { organizationBilling } from "@tearleads/api-shared/schema";
import type { QueryDocumentPullsResponse } from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import {
  buildDocumentPullQueryItem,
  createSharedAndPersonalPullBatch,
  runDocumentPullsWorkflow,
} from "../../../../test/helpers/documents/pullQueryFixtures";
import { postDocumentPullsQuery } from "../../../../test/helpers/documents/routeFixtures";
import {
  createDocument,
  registeredRoot,
} from "../../../../test/helpers/keyingWriterProjectionKit";
import { withRequestTwoFactorStanding } from "../../../utils/requestTwoFactorStanding";

function expectPersonalSucceededAndSharedFailed(
  results: QueryDocumentPullsResponse["results"],
  docPersonalId: string,
  docSharedId: string,
  expectedFailure: { readonly body: unknown; readonly status: number },
): void {
  expect(results[0]).toMatchObject({
    documentId: docPersonalId,
    sync: { documentId: docPersonalId },
  });
  expect<unknown>(results[1]).toEqual({
    documentId: docSharedId,
    failure: expectedFailure,
  });
}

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
      runDocumentPullsWorkflow({
        fingerprint: shared.writer.fingerprint,
        items,
        userId: shared.writer.userId,
      }),
  );
  expectPersonalSucceededAndSharedFailed(
    twoFactorResult.results,
    docPersonal.id,
    docShared.id,
    {
      body: {
        code: "organization_two_factor_required",
        error: expect.any(String),
        organizationId: sharedOrgId,
      },
      status: 403,
    },
  );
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
  expectPersonalSucceededAndSharedFailed(
    billingBody.results,
    docPersonal.id,
    docShared.id,
    {
      body: {
        error: "Organization sync is not active",
        organizationId: sharedOrgId,
        reason: "billing_inactive",
      },
      status: 402,
    },
  );
});

test("an unregistered or revoked signer fingerprint refuses every item in the batch with 403", async () => {
  const { owner, root } = await registeredRoot();
  const docA = await createDocument({ owner, root });
  const docB = await createDocument({ owner, root });

  const result = await runDocumentPullsWorkflow({
    fingerprint: "0".repeat(64),
    items: [buildDocumentPullQueryItem(docA), buildDocumentPullQueryItem(docB)],
    userId: owner.userId,
  });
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
