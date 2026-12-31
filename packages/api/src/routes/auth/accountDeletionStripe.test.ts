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
  seedPendingStripeCheckoutAttempt,
  seedStripePersonalBilling,
  submitDeleteAccount,
} from "../../../test/helpers/auth/accountDeletionFixtures";
import { registerAndAuthenticateWithOrganization } from "../../../test/helpers/registerUser";
import { destroyUserSession, listUserSessions } from "../../middleware/session";
import { deleteAccount } from "../../services/auth/accountDeletion";
import { getDefaultApiServiceRuntime } from "../../services/runtime";
import { runRevenueCatWebhookWorkflow } from "../../workflows/billing/revenuecat/revenuecatWebhook";
import { DELETED_PERSONAL_ORGANIZATION_BILLING_REASON } from "../../workflows/billing/revenuecat/revenuecatWebhookApplication";

test("retires open Stripe checkout and cancels pre-webhook live subscription before tombstoning, failing closed on Stripe outage or unconfigured Stripe", async () => {
  const user = createTestUser();
  const personalOrgId = await registerAndAuthenticateWithOrganization(user);
  const now = await seedPendingStripeCheckoutAttempt({
    attemptId: "att_pending_webhook",
    organizationId: personalOrgId,
    userId: user.userId,
  });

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

test("refuses with 502 when a concurrent checkout reservation mutates Stripe billing state between cleanup and commit", async () => {
  const user = createTestUser();
  const personalOrgId = await registerAndAuthenticateWithOrganization(user);
  const now = new Date();
  let racedWriteApplied = false;

  const racingApp = createStripeAccountDeletionRoute({
    stripe: {
      env: STRIPE_TEST_ENV,
      fetchImpl: (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/v1/subscriptions/search")) {
          // Simulate another device reserving a Stripe checkout right after
          // Stripe cleanup returns empty and before commit locks the DB rows.
          if (!racedWriteApplied) {
            racedWriteApplied = true;
            await seedPendingStripeCheckoutAttempt({
              attemptId: "att_concurrent_race",
              now,
              organizationId: personalOrgId,
              userId: user.userId,
            });
          }
          return new Response(JSON.stringify({ data: [], has_more: false }));
        }
        return new Response(`unexpected stripe request: ${url}`, {
          status: 500,
        });
      }) as unknown as typeof fetch,
    },
  });

  const res = await submitDeleteAccount(user.token, {}, racingApp);
  expect(res.status).toBe(502);
  expect(await res.json()).toMatchObject({
    code: ACCOUNT_DELETE_ERROR_CODES.stripeCancellationFailed,
  });
  expect(await readUserDeletedAt(user.userId)).toBeNull();
});

test("uses direct subscription/customer lookups when Stripe Search returns empty, and fails closed when pending checkout cannot be resolved", async () => {
  // (a) Persisted customerId/subscriptionId succeeds even when Stripe Search is empty.
  const directUser = createTestUser();
  const directOrgId = await registerAndAuthenticateWithOrganization(directUser);
  const futureEnd = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
  const { customerId, subscriptionId } = await seedStripePersonalBilling({
    currentPeriodEndsAt: futureEnd,
    organizationId: directOrgId,
    userId: directUser.userId,
  });
  const cancelledSubs: string[] = [];

  const directApp = createStripeAccountDeletionRoute({
    stripe: {
      env: STRIPE_TEST_ENV,
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (
          url.includes("/v1/subscriptions/search") ||
          url.includes("/v1/customers/search")
        ) {
          return new Response(JSON.stringify({ data: [], has_more: false }));
        }
        if (
          method === "GET" &&
          url.includes(`/v1/subscriptions/${subscriptionId}`)
        ) {
          return new Response(
            JSON.stringify({
              customer: customerId,
              id: subscriptionId,
              metadata: { orgId: directOrgId, userId: directUser.userId },
              status: "active",
            }),
          );
        }
        if (
          method === "POST" &&
          url.includes(`/v1/subscriptions/${subscriptionId}`)
        ) {
          cancelledSubs.push(subscriptionId);
          return new Response(
            JSON.stringify({
              cancel_at: Math.floor(futureEnd.getTime() / 1000),
              id: subscriptionId,
            }),
          );
        }
        if (
          method === "GET" &&
          (url.includes("/v1/checkout/sessions?") ||
            url.includes("/v1/subscriptions?"))
        ) {
          return new Response(JSON.stringify({ data: [], has_more: false }));
        }
        return new Response(`unexpected stripe request: ${method} ${url}`, {
          status: 500,
        });
      }) as unknown as typeof fetch,
    },
  });

  const directRes = await submitDeleteAccount(directUser.token, {}, directApp);
  expect(directRes.status).toBe(200);
  expect(await directRes.json()).toMatchObject({
    deleted: true,
    stripeSubscriptionCancelled: true,
  });
  expect(cancelledSubs).toEqual([subscriptionId]);

  // (b) Pending checkoutAttemptId with no persisted customerId and empty Search -> fails closed 502.
  const unresolvedUser = createTestUser();
  const unresolvedOrgId =
    await registerAndAuthenticateWithOrganization(unresolvedUser);
  await seedPendingStripeCheckoutAttempt({
    attemptId: "att_search_lag",
    organizationId: unresolvedOrgId,
    userId: unresolvedUser.userId,
  });

  const emptySearchApp = createStripeAccountDeletionRoute({
    stripe: {
      env: STRIPE_TEST_ENV,
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({ data: [], has_more: false }),
        )) as unknown as typeof fetch,
    },
  });

  const unresolvedRes = await submitDeleteAccount(
    unresolvedUser.token,
    {},
    emptySearchApp,
  );
  expect(unresolvedRes.status).toBe(502);
  expect(await unresolvedRes.json()).toMatchObject({
    code: ACCOUNT_DELETE_ERROR_CODES.stripeCancellationFailed,
  });
  expect(await readUserDeletedAt(unresolvedUser.userId)).toBeNull();

  // (c) Expired checkoutAttemptId with no persisted customer/subscription and
  // empty Stripe Search resolves cleanly (200) instead of bricking deletion.
  const expiredCheckoutUser = createTestUser();
  const expiredCheckoutOrgId =
    await registerAndAuthenticateWithOrganization(expiredCheckoutUser);
  const past = new Date(Date.now() - 2 * 60 * 60 * 1000);
  await seedPendingStripeCheckoutAttempt({
    attemptId: "att_long_expired",
    now: past,
    organizationId: expiredCheckoutOrgId,
    userId: expiredCheckoutUser.userId,
  });
  const expiredRes = await submitDeleteAccount(
    expiredCheckoutUser.token,
    {},
    emptySearchApp,
  );
  expect(expiredRes.status).toBe(200);
  expect(await expiredRes.json()).toMatchObject({
    deleted: true,
    stripeSubscriptionCancelled: false,
  });
  expect(await readUserDeletedAt(expiredCheckoutUser.userId)).not.toBeNull();
});

function buildRevenueCatPersonalEvent(input: {
  readonly eventTimestampMs: number;
  readonly expirationAtMs: number;
  readonly originalTransactionId: string;
  readonly organizationId: string;
  readonly purchasedAtMs: number;
  readonly transactionId?: string;
  readonly type: "EXPIRATION" | "INITIAL_PURCHASE" | "RENEWAL";
  readonly userId: string;
}) {
  return {
    app_user_id: input.userId,
    entitlement_ids: ["sync"],
    environment: "PRODUCTION" as const,
    event_timestamp_ms: input.eventTimestampMs,
    expiration_at_ms: input.expirationAtMs,
    id: `evt_rc_${input.type.toLowerCase()}_${crypto.randomUUID()}`,
    original_transaction_id: input.originalTransactionId,
    product_id: "sync_solo_monthly",
    purchased_at_ms: input.purchasedAtMs,
    store: "APP_STORE" as const,
    subscriber_attributes: {
      orgId: { value: input.organizationId },
    },
    transaction_id: input.transactionId ?? `tx_${crypto.randomUUID()}`,
    type: input.type,
  };
}

test("ignores RevenueCat grant and revoke webhooks for a deleted personal owner without delaying immediate purge", async () => {
  const user = createTestUser();
  const personalOrgId = await registerAndAuthenticateWithOrganization(user);
  const now = new Date();
  const boundSubId = `tx_bound_${crypto.randomUUID()}`;

  // Apply a genuine INITIAL_PURCHASE webhook first so a subsequent EXPIRATION
  // revoke matches the bound native subscription and would overwrite
  // `purgeAfter` to `now + gracePeriod` without the deleted-owner guard.
  const initialPurchase = await runRevenueCatWebhookWorkflow(
    db,
    buildRevenueCatPersonalEvent({
      eventTimestampMs: now.getTime() - 10_000,
      expirationAtMs: now.getTime() + 7 * 24 * 60 * 60 * 1000,
      organizationId: personalOrgId,
      originalTransactionId: boundSubId,
      purchasedAtMs: now.getTime() - 10_000,
      transactionId: boundSubId,
      type: "INITIAL_PURCHASE",
      userId: user.userId,
    }),
    new Date(now.getTime() - 5_000),
  );
  expect(initialPurchase.status).toBe("applied");

  await deleteAccount(
    getDefaultApiServiceRuntime(),
    { destroyUserSession, listUserSessions },
    { sourceIpAddress: null, userId: user.userId },
    { acknowledgeActiveNativeSubscription: true },
    {
      now: () => now,
      // Hold purge so personal org sits in disabled + purgeAfter=now.
      runOrganizationPurgeMaintenance: async () => ({
        claimed: 0,
        failed: 0,
        purged: 0,
        scanned: 0,
        skipped: 1,
      }),
    },
  );

  const renewalOutcome = await runRevenueCatWebhookWorkflow(
    db,
    buildRevenueCatPersonalEvent({
      eventTimestampMs: now.getTime() + 1_000,
      expirationAtMs: now.getTime() + 30 * 24 * 60 * 60 * 1000,
      organizationId: personalOrgId,
      originalTransactionId: boundSubId,
      purchasedAtMs: now.getTime() + 1_000,
      type: "RENEWAL",
      userId: user.userId,
    }),
    new Date(now.getTime() + 2_000),
  );
  expect(renewalOutcome).toEqual({
    reason: DELETED_PERSONAL_ORGANIZATION_BILLING_REASON,
    status: "ignored",
  });

  const revokeOutcome = await runRevenueCatWebhookWorkflow(
    db,
    buildRevenueCatPersonalEvent({
      eventTimestampMs: now.getTime() + 3_000,
      expirationAtMs: now.getTime() + 3_000,
      organizationId: personalOrgId,
      originalTransactionId: boundSubId,
      purchasedAtMs: now.getTime() - 10_000,
      type: "EXPIRATION",
      userId: user.userId,
    }),
    new Date(now.getTime() + 4_000),
  );
  expect(revokeOutcome).toEqual({
    reason: DELETED_PERSONAL_ORGANIZATION_BILLING_REASON,
    status: "ignored",
  });

  const [billing] = await db
    .select({
      purgeAfter: organizationBilling.purgeAfter,
      status: organizationBilling.status,
    })
    .from(organizationBilling)
    .where(eq(organizationBilling.organizationId, personalOrgId));
  expect(billing?.status).toBe("disabled");
  expect(billing?.purgeAfter?.getTime()).toBe(now.getTime());
});

test("sweeps all user sessions immediately after tombstone commit before running personal org purge", async () => {
  const user = createTestUser();
  await registerAndAuthenticateWithOrganization(user);
  const timeline: string[] = [];

  await deleteAccount(
    getDefaultApiServiceRuntime(),
    {
      destroyUserSession: async (input) => {
        timeline.push("destroy-session");
        return destroyUserSession(input);
      },
      listUserSessions,
    },
    { sourceIpAddress: null, userId: user.userId },
    {},
    {
      runOrganizationPurgeMaintenance: async () => {
        timeline.push("purge-org");
        return {
          claimed: 1,
          failed: 0,
          purged: 1,
          scanned: 1,
          skipped: 0,
        };
      },
    },
  );

  expect(timeline).toEqual(["destroy-session", "purge-org"]);
});
