import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { revenuecatWebhookEvents } from "@tearleads/api-shared/schema";
import {
  expectOkBillingSnapshot,
  registerBillingOrg,
  requestBillingRoute,
  updateOrganizationBillingRow,
} from "../../../test/helpers/billing/billingRouteFixtures";
import {
  readBillingStatusValue,
  registerLocalPersonalOrg,
  replaceStripeSeatBinding,
} from "../../../test/helpers/billing/billingWorkflowFixtures";
import { addSyntheticEffectiveOrganizationMembers } from "../../../test/helpers/billing/revenuecatWebhook";
import {
  setTestOrganizationBillingExpiredTrial,
  setTestOrganizationBillingLocal,
} from "../../../test/helpers/organizations/organizationBilling";
import { routeApp } from "../../routeApp";
import {
  getOrganizationBilling,
  getOrganizationBillingManagementUrl,
} from "../../services/billing/organizationBilling";
import { getDefaultApiServiceRuntime } from "../../services/runtime";

test("an org admin reads local billing and starts a trial", async () => {
  // Test registration enables sync by default; this test exercises the
  // local -> trial transition, so start from the provisioned `local` state.
  const { organizationId, user: admin } = await registerLocalPersonalOrg();

  const billing = await expectOkBillingSnapshot(
    await requestBillingRoute(
      routeApp,
      `/organizations/${organizationId}/billing`,
      { user: admin },
    ),
  );
  expect(billing.status).toBe("local");
  expect(billing.activeMemberCount).toBe(1);
  expect(billing.trialEndsAt).toBeNull();

  const trialing = await expectOkBillingSnapshot(
    await requestBillingRoute(
      routeApp,
      `/organizations/${organizationId}/billing/trial`,
      { method: "POST", user: admin },
    ),
  );
  expect(trialing.status).toBe("trialing");
  expect(trialing.trialEndsAt).not.toBeNull();
  expect(trialing.seatCount).toBe(10);

  // Starting the trial again is idempotent, not an error.
  const stillTrialing = await expectOkBillingSnapshot(
    await requestBillingRoute(
      routeApp,
      `/organizations/${organizationId}/billing/trial`,
      { method: "POST", user: admin },
    ),
  );
  expect(stillTrialing.status).toBe("trialing");
});

test("a free trial bounds an oversized roster to ten sync seats", async () => {
  const { organizationId, user: admin } = await registerBillingOrg();
  await addSyntheticEffectiveOrganizationMembers({
    actor: admin,
    count: 10,
    organizationId,
  });
  await setTestOrganizationBillingLocal(organizationId);

  const billing = await expectOkBillingSnapshot(
    await requestBillingRoute(
      routeApp,
      `/organizations/${organizationId}/billing/trial`,
      { method: "POST", user: admin },
    ),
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
  const { organizationId, user: admin } = await registerBillingOrg();
  // A `trialing` row whose trial has already lapsed, not yet flipped in the db.
  await setTestOrganizationBillingExpiredTrial(organizationId);

  const billing = await expectOkBillingSnapshot(
    await requestBillingRoute(
      routeApp,
      `/organizations/${organizationId}/billing`,
      { user: admin },
    ),
  );
  // The read surfaces the effective, in-memory expired state...
  expect(billing.status).toBe("disabled");

  // ...but must NOT persist it: reads run inside read transactions and a
  // write-on-read would poison a pg transaction on a read replica. The stored
  // row is still `trialing`; persisting the transition is the background sweep's
  // job.
  expect(await readBillingStatusValue(organizationId)).toBe("trialing");
});

test("management identifies Stripe and native subscription ownership", async () => {
  const { organizationId, user: admin } = await registerBillingOrg();
  await updateOrganizationBillingRow(organizationId, {
    provider: "revenuecat",
    providerProductId: "price_solo_test",
    status: "active",
  });

  // The snapshot names the same owner the management resolution acts on.
  const stripeDeps = {
    stripe: { env: { STRIPE_SYNC_SOLO_PRICE_ID: "price_solo_test" } },
  };
  const runtime = getDefaultApiServiceRuntime();
  const snapshotOwner = async (deps?: typeof stripeDeps) => {
    const { canCancelDirectly, subscriptionSource } =
      await getOrganizationBilling(runtime, organizationId, admin.userId, deps);
    return { canCancelDirectly, subscriptionSource };
  };
  expect(
    await getOrganizationBillingManagementUrl(
      runtime,
      organizationId,
      admin.userId,
      stripeDeps,
    ),
  ).toEqual({ managementUrl: null });
  expect(await snapshotOwner(stripeDeps)).toEqual({
    canCancelDirectly: true,
    subscriptionSource: "stripe",
  });

  await updateOrganizationBillingRow(organizationId, {
    providerCustomerId: admin.userId,
    providerProductId: "sync_team_5_monthly",
    providerSubscriptionId: "native-sub-1",
    status: "active",
  });
  await replaceStripeSeatBinding(organizationId, {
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
  expect(
    await getOrganizationBillingManagementUrl(
      runtime,
      organizationId,
      admin.userId,
      { revenueCat },
    ),
  ).toEqual({
    managementUrl: "https://apps.apple.com/account/subscriptions",
  });
  expect(await snapshotOwner()).toEqual({
    subscriptionSource: "native",
    canCancelDirectly: true,
  });

  await updateOrganizationBillingRow(organizationId, { status: "disabled" });
  expect(
    await getOrganizationBillingManagementUrl(
      runtime,
      organizationId,
      admin.userId,
      { revenueCat },
    ),
  ).toEqual({
    managementUrl: "https://apps.apple.com/account/subscriptions",
  });
  // While the quarantined Stripe subscription has not yet expired, keep
  // direct cancellation available even after the native subscription lapses.
  expect(await snapshotOwner()).toEqual({
    subscriptionSource: "native",
    canCancelDirectly: true,
  });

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
  expect(await snapshotOwner()).toEqual({
    subscriptionSource: "native",
    canCancelDirectly: false,
  });

  await updateOrganizationBillingRow(organizationId, {
    providerProductId: "price_solo_test",
    status: "disabled",
  });
  expect(
    await getOrganizationBillingManagementUrl(
      runtime,
      organizationId,
      admin.userId,
      stripeDeps,
    ),
  ).toEqual({ managementUrl: null });
  // A lapsed Stripe identity no longer owns anything: a new checkout may run.
  expect(await snapshotOwner(stripeDeps)).toEqual({
    canCancelDirectly: false,
    subscriptionSource: null,
  });

  await updateOrganizationBillingRow(organizationId, {
    providerProductId: "price_rotated",
    status: "active",
  });
  await replaceStripeSeatBinding(organizationId, {
    priceId: "price_rotated",
    subscriptionId: null,
    subscriptionItemId: "si_rotated",
  });
  expect(
    await getOrganizationBillingManagementUrl(
      runtime,
      organizationId,
      admin.userId,
    ),
  ).toEqual({ managementUrl: null });
  expect(await snapshotOwner()).toEqual({
    canCancelDirectly: true,
    subscriptionSource: "stripe",
  });
});

test("a Stripe subscription awaiting renewal keeps its owner past period end", async () => {
  const { organizationId, user: admin } = await registerBillingOrg();
  const stripeDeps = {
    stripe: { env: { STRIPE_SYNC_SOLO_PRICE_ID: "price_solo_test" } },
  };
  const now = Date.now();
  await updateOrganizationBillingRow(organizationId, {
    currentPeriodEndsAt: new Date(now - 10 * 24 * 60 * 60 * 1000),
    currentPeriodStartsAt: new Date(now - 40 * 24 * 60 * 60 * 1000),
    provider: "revenuecat",
    providerProductId: "price_solo_test",
    seatCount: 1,
    status: "active",
  });

  // The read path projects the lapse in memory, but the renewal webhook has
  // not landed: the subscription is still owned, so no second checkout is
  // offered and the management resolution agrees.
  const runtime = getDefaultApiServiceRuntime();
  const snapshot = await getOrganizationBilling(
    runtime,
    organizationId,
    admin.userId,
    stripeDeps,
  );
  expect(snapshot.status).toBe("disabled");
  expect(snapshot.subscriptionSource).toBe("stripe");
  expect(snapshot.canCancelDirectly).toBe(true);
  expect(
    await getOrganizationBillingManagementUrl(
      runtime,
      organizationId,
      admin.userId,
      stripeDeps,
    ),
  ).toEqual({ managementUrl: null });

  // Once the lifecycle event has persisted the lapse, the owner is released.
  await updateOrganizationBillingRow(organizationId, { status: "disabled" });
  expect(
    (
      await getOrganizationBilling(
        runtime,
        organizationId,
        admin.userId,
        stripeDeps,
      )
    ).subscriptionSource,
  ).toBeNull();
});

test("starting a trial on an active native organization reports its owner", async () => {
  const { organizationId, user: admin } = await registerBillingOrg();
  await updateOrganizationBillingRow(organizationId, {
    currentPeriodEndsAt: new Date(Date.now() + 20 * 24 * 60 * 60 * 1000),
    currentPeriodStartsAt: new Date(Date.now() - 10 * 24 * 60 * 60 * 1000),
    provider: "revenuecat",
    providerCustomerId: admin.userId,
    providerProductId: "sync_solo_monthly",
    providerSubscriptionId: "native-sub-trial-idempotent",
    seatCount: 1,
    status: "active",
  });

  // The trial request is idempotent for an already active organization and
  // must return that organization's snapshot, owner included.
  const billing = await expectOkBillingSnapshot(
    await requestBillingRoute(
      routeApp,
      `/organizations/${organizationId}/billing/trial`,
      { method: "POST", user: admin },
    ),
  );
  expect(billing.status).toBe("active");
  expect(billing.subscriptionSource).toBe("native");
});

test("a non-member cannot read or change another org's billing", async () => {
  const { organizationId, user: owner } = await registerBillingOrg();
  const { user: intruder } = await registerBillingOrg();

  expect(
    (
      await requestBillingRoute(
        routeApp,
        `/organizations/${organizationId}/billing`,
        { user: intruder },
      )
    ).status,
  ).toBe(403);

  expect(
    (
      await requestBillingRoute(
        routeApp,
        `/organizations/${organizationId}/billing/trial`,
        { method: "POST", user: intruder },
      )
    ).status,
  ).toBe(403);

  expect(
    (
      await requestBillingRoute(
        routeApp,
        `/organizations/${organizationId}/billing/native/play_store/claim`,
        { method: "POST", user: intruder },
      )
    ).status,
  ).toBe(403);

  expect(
    (
      await requestBillingRoute(
        routeApp,
        `/organizations/${organizationId}/billing/native/stripe/claim`,
        { method: "POST", user: owner },
      )
    ).status,
  ).toBe(400);
});
