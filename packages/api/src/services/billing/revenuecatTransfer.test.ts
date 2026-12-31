import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  organizationBilling,
  organizationBillingStripeSeats,
  users,
} from "@tearleads/api-shared/schema";
import { eq } from "drizzle-orm";
import {
  expectWebhookEventUnclaimed,
  readBillingStatusValue,
} from "../../../test/helpers/billing/billingWorkflowFixtures";
import { seedNativeSubscriptionStore } from "../../../test/helpers/billing/nativeSubscriptionBindingFixture";
import {
  createTransferEvent,
  playStoreTransferFetch,
  REVENUECAT_TRANSFER_ENV,
  readWebhookEventOutcome,
  registerPersonalOrganization,
  registerRestoreOrganization,
  seedActiveNativeBillingRow,
} from "../../../test/helpers/billing/revenuecatTransferFixtures";
import { getDefaultApiServiceRuntime } from "../runtime";
import { claimNativeOrganizationSubscription } from "./organizationBilling";
import { processRevenueCatWebhook } from "./revenuecatWebhook";

test("only an authenticated claim can move billing before a transfer webhook", async () => {
  const previous = await registerPersonalOrganization();
  const destination = await registerRestoreOrganization();
  await seedActiveNativeBillingRow({
    organizationId: previous.organizationId,
    subscriptionId: "GPA.transfer-webhook",
    userId: previous.user.userId,
  });
  const event = createTransferEvent({
    store: "PLAY_STORE",
    transferredFrom: [previous.user.userId],
    transferredTo: [destination.user.userId],
  });

  const runtime = getDefaultApiServiceRuntime();
  const deps = {
    env: REVENUECAT_TRANSFER_ENV,
    fetchImpl: playStoreTransferFetch(),
  };
  expect(await processRevenueCatWebhook(runtime, event, deps)).toEqual({
    reason: "Transfer awaits an authenticated native subscription claim",
    status: "retry",
  });
  expect(await readBillingStatusValue(previous.organizationId)).toBe("active");

  await claimNativeOrganizationSubscription(
    runtime,
    destination.organizationId,
    destination.user.userId,
    "play_store",
    deps,
  );
  expect(await processRevenueCatWebhook(runtime, event, deps)).toEqual({
    billingStatus: "active",
    organizationId: destination.organizationId,
    status: "applied",
  });
  expect(await processRevenueCatWebhook(runtime, event, deps)).toEqual({
    status: "duplicate",
  });

  const [oldBilling] = await db
    .select({
      disabledAt: organizationBilling.disabledAt,
      purgeAfter: organizationBilling.purgeAfter,
      status: organizationBilling.status,
    })
    .from(organizationBilling)
    .where(eq(organizationBilling.organizationId, previous.organizationId));
  const [newBilling] = await db
    .select({
      providerCustomerId: organizationBilling.providerCustomerId,
      seatCount: organizationBilling.seatCount,
      status: organizationBilling.status,
    })
    .from(organizationBilling)
    .where(eq(organizationBilling.organizationId, destination.organizationId));
  expect(oldBilling?.status).toBe("disabled");
  expect(oldBilling?.disabledAt).toBeInstanceOf(Date);
  expect(oldBilling?.purgeAfter).toBeInstanceOf(Date);
  expect(newBilling).toEqual({
    providerCustomerId: destination.user.userId,
    seatCount: 5,
    status: "active",
  });
});

test("a transfer without its optional store resolves the sole native subscription", async () => {
  const destination = await registerRestoreOrganization();
  const event = createTransferEvent({
    transferredTo: [destination.user.userId],
  });
  const deps = {
    env: REVENUECAT_TRANSFER_ENV,
    fetchImpl: playStoreTransferFetch("GPA.store-optional", {
      includeStatus: false,
    }),
  };

  const runtime = getDefaultApiServiceRuntime();
  await claimNativeOrganizationSubscription(
    runtime,
    destination.organizationId,
    destination.user.userId,
    "play_store",
    deps,
  );
  expect(await processRevenueCatWebhook(runtime, event, deps)).toEqual({
    billingStatus: "active",
    organizationId: destination.organizationId,
    status: "applied",
  });
});

test("a transfer follows an existing native binding outside the personal organization", async () => {
  const destination = await registerPersonalOrganization();
  const replacementDefault = await registerPersonalOrganization();
  const subscriptionId = `GPA.non-default-${crypto.randomUUID()}`;
  await db
    .update(users)
    .set({ defaultOrganizationId: replacementDefault.organizationId })
    .where(eq(users.id, destination.user.userId));
  await seedActiveNativeBillingRow({
    organizationId: destination.organizationId,
    subscriptionId,
    userId: destination.user.userId,
  });
  await seedNativeSubscriptionStore({
    appUserId: destination.user.userId,
    organizationId: destination.organizationId,
    subscriptionId,
    store: "PLAY_STORE",
  });
  const event = createTransferEvent({
    store: "PLAY_STORE",
    transferredTo: [destination.user.userId],
  });

  expect(
    await processRevenueCatWebhook(getDefaultApiServiceRuntime(), event, {
      env: REVENUECAT_TRANSFER_ENV,
      fetchImpl: playStoreTransferFetch(subscriptionId),
    }),
  ).toEqual({
    billingStatus: "active",
    organizationId: destination.organizationId,
    status: "applied",
  });
});

test("permanent transfer claim rejections are acknowledged without redelivery", async () => {
  const destination = await registerPersonalOrganization();
  const eventId = crypto.randomUUID();
  const subscriptionId = `GPA.transfer-permanent-${eventId}`;
  await seedActiveNativeBillingRow({
    organizationId: destination.organizationId,
    subscriptionId,
    userId: destination.user.userId,
  });
  await db
    .update(organizationBillingStripeSeats)
    .set({ subscriptionId: `sub_${crypto.randomUUID()}` })
    .where(
      eq(
        organizationBillingStripeSeats.organizationId,
        destination.organizationId,
      ),
    );
  const event = createTransferEvent({
    id: eventId,
    store: "PLAY_STORE",
    transferredTo: [destination.user.userId],
  });
  const deps = {
    env: REVENUECAT_TRANSFER_ENV,
    fetchImpl: playStoreTransferFetch(subscriptionId),
  };

  expect(
    await processRevenueCatWebhook(getDefaultApiServiceRuntime(), event, deps),
  ).toEqual({
    reason:
      "Cancel the organization's web subscription before moving a native subscription",
    status: "ignored",
  });
  expect(await readWebhookEventOutcome(eventId)).toBe("ignored");
  expect(
    await processRevenueCatWebhook(getDefaultApiServiceRuntime(), event, deps),
  ).toEqual({ status: "duplicate" });
});

test("missing receipts and ambiguous transfer ownership are permanent", async () => {
  const destination = await registerPersonalOrganization();
  const event = createTransferEvent({
    transferredTo: [destination.user.userId],
  });
  const runtime = getDefaultApiServiceRuntime();
  expect(
    await processRevenueCatWebhook(runtime, event, {
      env: REVENUECAT_TRANSFER_ENV,
      fetchImpl: (async (_input: RequestInfo | URL) =>
        Response.json({ items: [] })) as typeof fetch,
    }),
  ).toEqual({
    reason: "Transferred subscription is not active",
    status: "ignored",
  });
  expect(await readWebhookEventOutcome(event.id)).toBe("ignored");

  expect(
    await processRevenueCatWebhook(
      runtime,
      { ...event, id: crypto.randomUUID(), store: "PLAY_STORE" },
      {
        env: REVENUECAT_TRANSFER_ENV,
        fetchImpl: (async (_input: RequestInfo | URL) =>
          Response.json({
            items: [
              {
                environment: "sandbox",
                gives_access: true,
                product_id: "prod_team_5",
                store: "play_store",
                store_subscription_identifier: "GPA.ambiguous-1",
              },
              {
                environment: "sandbox",
                gives_access: true,
                product_id: "prod_team_5",
                store: "play_store",
                store_subscription_identifier: "GPA.ambiguous-2",
              },
            ],
          })) as typeof fetch,
      },
    ),
  ).toEqual({
    reason: "Transferred subscription verification is ambiguous",
    status: "ignored",
  });

  const secondDestination = await registerPersonalOrganization();
  expect(
    await processRevenueCatWebhook(
      runtime,
      {
        ...event,
        id: crypto.randomUUID(),
        transferred_to: [
          destination.user.userId,
          secondDestination.user.userId,
        ],
      },
      { env: REVENUECAT_TRANSFER_ENV, fetchImpl: playStoreTransferFetch() },
    ),
  ).toEqual({
    reason: "Transfer has more than one registered destination",
    status: "ignored",
  });
});

test("a missing RevenueCat customer retries while transfer data propagates", async () => {
  const destination = await registerPersonalOrganization();
  const event = createTransferEvent({
    store: "PLAY_STORE",
    transferredTo: [destination.user.userId],
  });
  expect(
    await processRevenueCatWebhook(getDefaultApiServiceRuntime(), event, {
      env: REVENUECAT_TRANSFER_ENV,
      fetchImpl: (async (_input: RequestInfo | URL) =>
        new Response(null, { status: 404 })) as typeof fetch,
    }),
  ).toEqual({
    reason: "Transferred subscription has not propagated to RevenueCat",
    status: "retry",
  });
  await expectWebhookEventUnclaimed(event.id);
});

test("an unconfirmed transfer expires into an audited permanent outcome", async () => {
  const destination = await registerPersonalOrganization();
  const event = createTransferEvent({
    store: "PLAY_STORE",
    timestampMs: Date.now() - 2 * 24 * 60 * 60 * 1000,
    transferredTo: [destination.user.userId],
  });
  expect(
    await processRevenueCatWebhook(getDefaultApiServiceRuntime(), event, {
      env: REVENUECAT_TRANSFER_ENV,
      fetchImpl: playStoreTransferFetch(`GPA.expired-${event.id}`),
    }),
  ).toEqual({
    reason: "Transfer was not confirmed by an authenticated native claim",
    status: "ignored",
  });
  expect(await readWebhookEventOutcome(event.id)).toBe("ignored");
});

test("production ignores Test Store transfers even without a sandbox marker", async () => {
  const destination = await registerPersonalOrganization();
  expect(
    await processRevenueCatWebhook(
      getDefaultApiServiceRuntime(),
      createTransferEvent({
        environment: null,
        store: "TEST_STORE",
        transferredTo: [destination.user.userId],
      }),
      {
        env: {
          REVENUECAT_PROJECT_ID: "proj_1",
          REVENUECAT_V2_SECRET_KEY: "sk_test",
        },
        fetchImpl: (async (_input: RequestInfo | URL): Promise<Response> => {
          throw new Error("production Test Store must not reach RevenueCat");
        }) as typeof fetch,
      },
    ),
  ).toEqual({ reason: "Test Store transfer ignored", status: "ignored" });
});
