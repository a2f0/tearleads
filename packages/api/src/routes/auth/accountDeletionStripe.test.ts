import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { organizationBilling } from "@tearleads/api-shared/schema";
import { createTestUser } from "@tearleads/test-utils";
import { ACCOUNT_DELETE_ERROR_CODES } from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import {
  createStripeAccountDeletionRoute,
  expectStripeOutageFailsClosed,
  readUserDeletedAt,
  STRIPE_TEST_ENV,
  submitDeleteAccount,
} from "../../../test/helpers/auth/accountDeletionFixtures";
import { registerAndAuthenticateWithOrganization } from "../../../test/helpers/registerUser";

test("retires open Stripe checkout and cancels pre-webhook live subscription before tombstoning, failing closed on Stripe outage or unconfigured Stripe", async () => {
  const user = createTestUser();
  const personalOrgId = await registerAndAuthenticateWithOrganization(user);
  const now = new Date();
  // Local billing row is still stale (`trialing`, `provider: null`), with a
  // pending checkout attempt recorded before Stripe's webhook arrived.
  await db
    .update(organizationBilling)
    .set({
      checkoutAttemptExpiresAt: new Date(now.getTime() + 30 * 60 * 1000),
      checkoutAttemptId: "att_pending_webhook",
      checkoutAttemptMode: "hosted",
      checkoutAttemptSeatQuantity: 1,
      checkoutAttemptStartedAt: now,
      checkoutAttemptUserId: user.userId,
      provider: null,
      providerCustomerId: null,
      providerProductId: null,
      status: "trialing",
    })
    .where(eq(organizationBilling.organizationId, personalOrgId));

  // 1. Unconfigured Stripe -> fails closed with 502 while checkoutAttemptId is set.
  const unconfiguredApp = createStripeAccountDeletionRoute({
    stripe: { env: {} },
  });
  const unconfiguredRes = await submitDeleteAccount(
    user.token,
    {},
    unconfiguredApp,
  );
  expect(unconfiguredRes.status).toBe(502);
  expect(await unconfiguredRes.json()).toMatchObject({
    code: ACCOUNT_DELETE_ERROR_CODES.stripeCancellationFailed,
  });
  expect(await readUserDeletedAt(user.userId)).toBeNull();

  // 2. Stripe outage -> fails closed with 502 leaving user and session intact.
  await expectStripeOutageFailsClosed({
    token: user.token,
    userId: user.userId,
  });

  // 3. Stripe succeeds -> expires open checkout session and cancels the
  // pre-webhook live subscription BEFORE tombstoning.
  const customerId = `cus_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const openSessionId = `cs_open_${crypto.randomUUID().replaceAll("-", "").slice(0, 10)}`;
  const liveSubId = `sub_prewebhook_${crypto.randomUUID().replaceAll("-", "").slice(0, 10)}`;
  const expiredSessions: string[] = [];
  const cancelledSubs: string[] = [];
  let deletedAtDuringCancel: Date | null | undefined;

  const succeedingApp = createStripeAccountDeletionRoute({
    stripe: {
      env: STRIPE_TEST_ENV,
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url.includes("/v1/customers/search")) {
          return new Response(
            JSON.stringify({ data: [{ id: customerId }], has_more: false }),
          );
        }
        if (method === "GET" && url.includes("/v1/checkout/sessions?")) {
          return new Response(
            JSON.stringify({
              data: [
                {
                  created: Math.floor(now.getTime() / 1000),
                  id: openSessionId,
                  status: "open",
                },
              ],
              has_more: false,
            }),
          );
        }
        if (
          method === "POST" &&
          url.includes(`/v1/checkout/sessions/${openSessionId}/expire`)
        ) {
          expiredSessions.push(openSessionId);
          return new Response(
            JSON.stringify({ id: openSessionId, status: "expired" }),
          );
        }
        if (method === "GET" && url.includes("/v1/subscriptions?")) {
          return new Response(
            JSON.stringify({
              data: [
                {
                  customer: customerId,
                  id: liveSubId,
                  metadata: { orgId: personalOrgId, userId: user.userId },
                  status: "active",
                },
              ],
              has_more: false,
            }),
          );
        }
        if (
          method === "POST" &&
          url.includes(`/v1/subscriptions/${liveSubId}`)
        ) {
          deletedAtDuringCancel = await readUserDeletedAt(user.userId);
          cancelledSubs.push(liveSubId);
          return new Response(
            JSON.stringify({
              cancel_at: Math.floor(now.getTime() / 1000) + 86400,
              id: liveSubId,
            }),
          );
        }
        return new Response(`unexpected stripe request: ${method} ${url}`, {
          status: 500,
        });
      }) as unknown as typeof fetch,
    },
  });

  const okRes = await submitDeleteAccount(user.token, {}, succeedingApp);
  expect(okRes.status).toBe(200);
  expect(await okRes.json()).toMatchObject({
    deleted: true,
    stripeSubscriptionCancelled: true,
  });
  expect(expiredSessions).toEqual([openSessionId]);
  expect(cancelledSubs).toEqual([liveSubId]);
  expect(deletedAtDuringCancel).toBeNull();
  expect(await readUserDeletedAt(user.userId)).not.toBeNull();
});
