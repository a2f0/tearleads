import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  organizationBilling,
  organizationBillingStripeSeats,
  revenuecatWebhookEvents,
} from "@tearleads/api-shared/schema";
import { createTestUser, type TestUser } from "@tearleads/test-utils";
import { isOrganizationBillingResponse } from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import invariant from "invariant";
import {
  setTestOrganizationBillingExpiredTrial,
  setTestOrganizationBillingLocal,
} from "../../../test/helpers/organizationBilling";
import { registerAndAuthenticateWithOrganization } from "../../../test/helpers/registerUser";
import { addSyntheticEffectiveOrganizationMembers } from "../../../test/helpers/revenuecatWebhook";
import { routeApp } from "../../routeApp";
import {
  getOrganizationBilling,
  getOrganizationBillingManagementUrl,
} from "../../services/billing/organizationBilling";
import { getDefaultApiServiceRuntime } from "../../services/runtime";

function authHeader(user: TestUser): { Authorization: string } {
  return { Authorization: `Bearer ${user.token}` };
}

test("an org admin reads local billing and starts a trial", async () => {
  const admin = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(admin);
  // Test registration enables sync by default; this test exercises the
  // local -> trial transition, so start from the provisioned `local` state.
  await setTestOrganizationBillingLocal(organizationId);

  const readResponse = await routeApp.request(
    `/organizations/${organizationId}/billing`,
    { headers: authHeader(admin) },
  );
  expect(readResponse.status).toBe(200);
  const billing = await readResponse.json();
  invariant(
    isOrganizationBillingResponse(billing),
    "expected billing response",
  );
  expect(billing.status).toBe("local");
  expect(billing.activeMemberCount).toBe(1);
  expect(billing.trialEndsAt).toBeNull();

  const trialResponse = await routeApp.request(
    `/organizations/${organizationId}/billing/trial`,
    { headers: authHeader(admin), method: "POST" },
  );
  expect(trialResponse.status).toBe(200);
  const trialing = await trialResponse.json();
  invariant(
    isOrganizationBillingResponse(trialing),
    "expected billing response",
  );
  expect(trialing.status).toBe("trialing");
  expect(trialing.trialEndsAt).not.toBeNull();
  expect(trialing.seatCount).toBe(10);

  // Starting the trial again is idempotent, not an error.
  const trialAgain = await routeApp.request(
    `/organizations/${organizationId}/billing/trial`,
    { headers: authHeader(admin), method: "POST" },
  );
  expect(trialAgain.status).toBe(200);
  const stillTrialing = await trialAgain.json();
  invariant(
    isOrganizationBillingResponse(stillTrialing),
    "expected billing response",
  );
  expect(stillTrialing.status).toBe("trialing");
});

test("a free trial bounds an oversized roster to ten sync seats", async () => {
  const admin = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(admin);
  await addSyntheticEffectiveOrganizationMembers({
    actor: admin,
    count: 10,
    organizationId,
  });
  await setTestOrganizationBillingLocal(organizationId);

  const response = await routeApp.request(
    `/organizations/${organizationId}/billing/trial`,
    { headers: authHeader(admin), method: "POST" },
  );

  expect(response.status).toBe(200);
  const billing = await response.json();
  invariant(
    isOrganizationBillingResponse(billing),
    "expected billing response",
  );
  expect(billing).toMatchObject({
    activeMemberCount: 11,
    assignedSeatCount: 10,
    currentUserHasSyncSeat: true,
    seatCount: 10,
    status: "trialing",
  });
});

test("reading an expired trial reports disabled without writing on the read path", async () => {
  const admin = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(admin);
  // A `trialing` row whose trial has already lapsed, not yet flipped in the db.
  await setTestOrganizationBillingExpiredTrial(organizationId);

  const readResponse = await routeApp.request(
    `/organizations/${organizationId}/billing`,
    { headers: authHeader(admin) },
  );
  expect(readResponse.status).toBe(200);
  const billing = await readResponse.json();
  invariant(
    isOrganizationBillingResponse(billing),
    "expected billing response",
  );
  // The read surfaces the effective, in-memory expired state...
  expect(billing.status).toBe("disabled");

  // ...but must NOT persist it: reads run inside read transactions and a
  // write-on-read would poison a pg transaction on a read replica. The stored
  // row is still `trialing`; persisting the transition is the background sweep's
  // job.
  const [stored] = await db
    .select({ status: organizationBilling.status })
    .from(organizationBilling)
    .where(eq(organizationBilling.organizationId, organizationId));
  invariant(stored, "expected stored billing row");
  expect(stored.status).toBe("trialing");
});

test("management identifies Stripe and native subscription ownership", async () => {
  const admin = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(admin);
  await db
    .update(organizationBilling)
    .set({
      provider: "revenuecat",
      providerProductId: "price_solo_test",
      status: "active",
    })
    .where(eq(organizationBilling.organizationId, organizationId));

  // The snapshot names the same owner the management resolution acts on.
  const stripeDeps = {
    stripe: { env: { STRIPE_SYNC_SOLO_PRICE_ID: "price_solo_test" } },
  };
  const snapshotOwner = async (deps?: typeof stripeDeps) => {
    const { canCancelDirectly, subscriptionSource } =
      await getOrganizationBilling(
        getDefaultApiServiceRuntime(),
        organizationId,
        admin.userId,
        deps,
      );
    return { canCancelDirectly, subscriptionSource };
  };
  const stripeManagement = await getOrganizationBillingManagementUrl(
    getDefaultApiServiceRuntime(),
    organizationId,
    admin.userId,
    stripeDeps,
  );
  expect(stripeManagement).toEqual({ managementUrl: null });
  expect(await snapshotOwner(stripeDeps)).toEqual({
    canCancelDirectly: true,
    subscriptionSource: "stripe",
  });

  await db
    .update(organizationBilling)
    .set({
      providerCustomerId: admin.userId,
      providerProductId: "sync_team_5_monthly",
      providerSubscriptionId: "native-sub-1",
      status: "active",
    })
    .where(eq(organizationBilling.organizationId, organizationId));
  await db
    .delete(organizationBillingStripeSeats)
    .where(eq(organizationBillingStripeSeats.organizationId, organizationId));
  await db.insert(organizationBillingStripeSeats).values({
    organizationId,
    priceId: null,
    subscriptionId: "sub_quarantined_native_takeover",
    subscriptionItemId: "si_quarantined_native_takeover",
  });
  const revenueCat = {
    env: {
      REVENUECAT_PROJECT_ID: "proj_test",
      REVENUECAT_V2_SECRET_KEY: "sk_test",
    },
    fetchImpl: (async () =>
      new Response(
        JSON.stringify({
          items: [
            {
              gives_access: true,
              management_url: "https://apps.apple.com/account/subscriptions",
              store_subscription_identifier: "native-sub-1",
            },
          ],
        }),
      )) as unknown as typeof fetch,
  };
  const nativeManagement = await getOrganizationBillingManagementUrl(
    getDefaultApiServiceRuntime(),
    organizationId,
    admin.userId,
    { revenueCat },
  );
  expect(nativeManagement).toEqual({
    managementUrl: "https://apps.apple.com/account/subscriptions",
  });
  expect(
    await getOrganizationBilling(
      getDefaultApiServiceRuntime(),
      organizationId,
      admin.userId,
    ),
  ).toMatchObject({ subscriptionSource: "native", canCancelDirectly: true });

  await db
    .update(organizationBilling)
    .set({ status: "disabled" })
    .where(eq(organizationBilling.organizationId, organizationId));
  const lapsedNativeManagement = await getOrganizationBillingManagementUrl(
    getDefaultApiServiceRuntime(),
    organizationId,
    admin.userId,
    { revenueCat },
  );
  expect(lapsedNativeManagement).toEqual({
    managementUrl: "https://apps.apple.com/account/subscriptions",
  });
  // While the quarantined Stripe subscription has not yet expired, keep
  // direct cancellation available even after the native subscription lapses.
  expect(
    await getOrganizationBilling(
      getDefaultApiServiceRuntime(),
      organizationId,
      admin.userId,
    ),
  ).toMatchObject({ subscriptionSource: "native", canCancelDirectly: true });

  await db.insert(revenuecatWebhookEvents).values({
    appUserId: admin.userId,
    eventId: `evt_quarantined_exp_${crypto.randomUUID()}`,
    eventTimestamp: new Date(),
    eventType: "EXPIRATION",
    organizationId,
    originalTransactionId: "sub_quarantined_native_takeover",
    outcome: "applied",
    store: "STRIPE",
    transactionId: "si_quarantined_native_takeover",
  });
  expect(
    await getOrganizationBilling(
      getDefaultApiServiceRuntime(),
      organizationId,
      admin.userId,
    ),
  ).toMatchObject({ subscriptionSource: "native", canCancelDirectly: false });

  await db
    .update(organizationBilling)
    .set({ providerProductId: "price_solo_test", status: "disabled" })
    .where(eq(organizationBilling.organizationId, organizationId));
  const staleStripeManagement = await getOrganizationBillingManagementUrl(
    getDefaultApiServiceRuntime(),
    organizationId,
    admin.userId,
    { stripe: { env: { STRIPE_SYNC_SOLO_PRICE_ID: "price_solo_test" } } },
  );
  expect(staleStripeManagement).toEqual({ managementUrl: null });
  // A lapsed Stripe identity no longer owns anything: a new checkout may run.
  expect(await snapshotOwner(stripeDeps)).toEqual({
    canCancelDirectly: false,
    subscriptionSource: null,
  });

  await db
    .update(organizationBilling)
    .set({ providerProductId: "price_rotated", status: "active" })
    .where(eq(organizationBilling.organizationId, organizationId));
  await db
    .delete(organizationBillingStripeSeats)
    .where(eq(organizationBillingStripeSeats.organizationId, organizationId));
  await db.insert(organizationBillingStripeSeats).values({
    organizationId,
    priceId: "price_rotated",
    subscriptionId: null,
    subscriptionItemId: "si_rotated",
  });
  const rotatedStripeManagement = await getOrganizationBillingManagementUrl(
    getDefaultApiServiceRuntime(),
    organizationId,
    admin.userId,
  );
  expect(rotatedStripeManagement).toEqual({ managementUrl: null });
  expect(await snapshotOwner()).toEqual({
    canCancelDirectly: true,
    subscriptionSource: "stripe",
  });
});

test("a Stripe subscription awaiting renewal keeps its owner past period end", async () => {
  const admin = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(admin);
  const stripeDeps = {
    stripe: { env: { STRIPE_SYNC_SOLO_PRICE_ID: "price_solo_test" } },
  };
  const now = Date.now();
  await db
    .update(organizationBilling)
    .set({
      currentPeriodEndsAt: new Date(now - 10 * 24 * 60 * 60 * 1000),
      currentPeriodStartsAt: new Date(now - 40 * 24 * 60 * 60 * 1000),
      provider: "revenuecat",
      providerProductId: "price_solo_test",
      seatCount: 1,
      status: "active",
    })
    .where(eq(organizationBilling.organizationId, organizationId));

  // The read path projects the lapse in memory, but the renewal webhook has
  // not landed: the subscription is still owned, so no second checkout is
  // offered and the management resolution agrees.
  const snapshot = await getOrganizationBilling(
    getDefaultApiServiceRuntime(),
    organizationId,
    admin.userId,
    stripeDeps,
  );
  expect(snapshot.status).toBe("disabled");
  expect(snapshot.subscriptionSource).toBe("stripe");
  expect(snapshot.canCancelDirectly).toBe(true);
  expect(
    await getOrganizationBillingManagementUrl(
      getDefaultApiServiceRuntime(),
      organizationId,
      admin.userId,
      stripeDeps,
    ),
  ).toEqual({ managementUrl: null });

  // Once the lifecycle event has persisted the lapse, the owner is released.
  await db
    .update(organizationBilling)
    .set({ status: "disabled" })
    .where(eq(organizationBilling.organizationId, organizationId));
  expect(
    (
      await getOrganizationBilling(
        getDefaultApiServiceRuntime(),
        organizationId,
        admin.userId,
        stripeDeps,
      )
    ).subscriptionSource,
  ).toBeNull();
});

test("starting a trial on an active native organization reports its owner", async () => {
  const admin = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(admin);
  await db
    .update(organizationBilling)
    .set({
      currentPeriodEndsAt: new Date(Date.now() + 20 * 24 * 60 * 60 * 1000),
      currentPeriodStartsAt: new Date(Date.now() - 10 * 24 * 60 * 60 * 1000),
      provider: "revenuecat",
      providerCustomerId: admin.userId,
      providerProductId: "sync_solo_monthly",
      providerSubscriptionId: "native-sub-trial-idempotent",
      seatCount: 1,
      status: "active",
    })
    .where(eq(organizationBilling.organizationId, organizationId));

  // The trial request is idempotent for an already active organization and
  // must return that organization's snapshot, owner included.
  const response = await routeApp.request(
    `/organizations/${organizationId}/billing/trial`,
    { headers: authHeader(admin), method: "POST" },
  );
  expect(response.status).toBe(200);
  const billing = await response.json();
  invariant(
    isOrganizationBillingResponse(billing),
    "expected billing response",
  );
  expect(billing.status).toBe("active");
  expect(billing.subscriptionSource).toBe("native");
});

test("a non-member cannot read or change another org's billing", async () => {
  const owner = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(owner);
  const intruder = createTestUser();
  await registerAndAuthenticateWithOrganization(intruder);

  const readResponse = await routeApp.request(
    `/organizations/${organizationId}/billing`,
    { headers: authHeader(intruder) },
  );
  expect(readResponse.status).toBe(403);

  const trialResponse = await routeApp.request(
    `/organizations/${organizationId}/billing/trial`,
    { headers: authHeader(intruder), method: "POST" },
  );
  expect(trialResponse.status).toBe(403);

  const claimResponse = await routeApp.request(
    `/organizations/${organizationId}/billing/native/play_store/claim`,
    { headers: authHeader(intruder), method: "POST" },
  );
  expect(claimResponse.status).toBe(403);

  const invalidStoreResponse = await routeApp.request(
    `/organizations/${organizationId}/billing/native/stripe/claim`,
    { headers: authHeader(owner), method: "POST" },
  );
  expect(invalidStoreResponse.status).toBe(400);
});
