import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { organizationBilling } from "@tearleads/api-shared/schema";
import { eq } from "drizzle-orm";
import { createOrganizationRequestBody } from "../../../test/helpers/api";
import { updateOrganizationBillingRow } from "../../../test/helpers/billing/billingRouteFixtures";
import { expectWebhookEventUnclaimed } from "../../../test/helpers/billing/billingWorkflowFixtures";
import { seedNativeSubscriptionStore } from "../../../test/helpers/billing/nativeSubscriptionBindingFixture";
import {
  createTransferEvent,
  playStoreTransferFetch,
  REVENUECAT_TRANSFER_ENV,
  registerPersonalOrganization,
  seedActiveNativeBillingRow,
} from "../../../test/helpers/billing/revenuecatTransferFixtures";
import { runCreateOrganizationWorkflow } from "../../workflows/organizations/provision/createOrganization";
import { getDefaultApiServiceRuntime } from "../runtime";
import { claimNativeOrganizationSubscription } from "./organizationBilling";
import { processRevenueCatWebhook } from "./revenuecatWebhook";

async function seedTwoActiveNativeBindings(input: {
  readonly appleOrganizationId: string;
  readonly appleSubscriptionId: string;
  readonly playOrganizationId: string;
  readonly playSubscriptionId: string;
  readonly userId: string;
}): Promise<void> {
  await seedActiveNativeBillingRow({
    organizationId: input.appleOrganizationId,
    productId: "sync_solo_monthly",
    seatCount: 1,
    subscriptionId: input.appleSubscriptionId,
    userId: input.userId,
  });
  await seedActiveNativeBillingRow({
    organizationId: input.playOrganizationId,
    subscriptionId: input.playSubscriptionId,
    userId: input.userId,
  });
}

test("a store-specific transfer selects its exact binding for a multi-store buyer", async () => {
  const { organizationId: personalOrgId, user } =
    await registerPersonalOrganization();
  const appleSubscriptionId = `apple-${crypto.randomUUID()}`;
  const playSubscriptionId = `GPA.play-${crypto.randomUUID()}`;
  const restored = await runCreateOrganizationWorkflow(
    db,
    await createOrganizationRequestBody(user),
    "http://localhost",
  );

  await seedTwoActiveNativeBindings({
    appleOrganizationId: personalOrgId,
    appleSubscriptionId,
    playOrganizationId: restored.organizationId,
    playSubscriptionId,
    userId: user.userId,
  });

  await seedNativeSubscriptionStore({
    appUserId: user.userId,
    organizationId: personalOrgId,
    subscriptionId: appleSubscriptionId,
    store: "APP_STORE",
  });
  await seedNativeSubscriptionStore({
    appUserId: user.userId,
    organizationId: restored.organizationId,
    subscriptionId: playSubscriptionId,
    store: "PLAY_STORE",
  });
  const outcome = await processRevenueCatWebhook(
    getDefaultApiServiceRuntime(),
    createTransferEvent({ store: "PLAY_STORE", transferredTo: [user.userId] }),
    {
      env: REVENUECAT_TRANSFER_ENV,
      fetchImpl: playStoreTransferFetch(playSubscriptionId),
    },
  );

  expect(outcome).toEqual({
    billingStatus: "active",
    organizationId: restored.organizationId,
    status: "applied",
  });
  const rows = await db
    .select({
      organizationId: organizationBilling.organizationId,
      subscriptionId: organizationBilling.providerSubscriptionId,
    })
    .from(organizationBilling)
    .where(eq(organizationBilling.providerCustomerId, user.userId));
  expect(rows).toEqual(
    expect.arrayContaining([
      {
        organizationId: personalOrgId,
        subscriptionId: appleSubscriptionId,
      },
      {
        organizationId: restored.organizationId,
        subscriptionId: playSubscriptionId,
      },
    ]),
  );
});

test("a pre-claim transfer retries across multiple retained bindings", async () => {
  const { organizationId: personalOrgId, user } =
    await registerPersonalOrganization();
  const firstSubscriptionId = `apple-${crypto.randomUUID()}`;
  const secondSubscriptionId = `GPA.play-${crypto.randomUUID()}`;
  const transferredSubscriptionId = `GPA.transferred-${crypto.randomUUID()}`;
  const secondOrganization = await runCreateOrganizationWorkflow(
    db,
    await createOrganizationRequestBody(user),
    "http://localhost",
  );
  const restoreOrganization = await runCreateOrganizationWorkflow(
    db,
    await createOrganizationRequestBody(user),
    "http://localhost",
  );
  await updateOrganizationBillingRow(restoreOrganization.organizationId, {
    nativeRestoreUserId: user.userId,
  });
  await seedTwoActiveNativeBindings({
    appleOrganizationId: personalOrgId,
    appleSubscriptionId: firstSubscriptionId,
    playOrganizationId: secondOrganization.organizationId,
    playSubscriptionId: secondSubscriptionId,
    userId: user.userId,
  });
  const event = createTransferEvent({
    store: "PLAY_STORE",
    transferredTo: [user.userId],
  });
  const runtime = getDefaultApiServiceRuntime();
  const deps = {
    env: REVENUECAT_TRANSFER_ENV,
    fetchImpl: playStoreTransferFetch(transferredSubscriptionId),
  };

  expect(await processRevenueCatWebhook(runtime, event, deps)).toEqual({
    reason: "Transfer subscription destination is ambiguous",
    status: "retry",
  });
  await expectWebhookEventUnclaimed(event.id);

  await claimNativeOrganizationSubscription(
    runtime,
    restoreOrganization.organizationId,
    user.userId,
    "play_store",
    deps,
  );
  expect(await processRevenueCatWebhook(runtime, event, deps)).toEqual({
    billingStatus: "active",
    organizationId: restoreOrganization.organizationId,
    status: "applied",
  });
});
