import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  organizationBilling,
  revenuecatWebhookEvents,
} from "@tearleads/api-shared/schema";
import { and, eq } from "drizzle-orm";
import { registerLocalPersonalOrg } from "../../../../test/helpers/billing/billingWorkflowFixtures";
import { playReplacementApiDeps } from "../../../../test/helpers/billing/revenuecatPlayReplacement";
import {
  buildNativeWebhookEvent,
  laterBareRevenueCatEvent,
} from "../../../../test/helpers/billing/revenuecatWorkflowFixtures";
import { resolveVerifiedPlayReplacement } from "./revenuecatPlayReplacement";
import { runRevenueCatWebhookWorkflow } from "./revenuecatWebhook";

const PRODUCT_ID = "sync_solo_monthly";

/** An organization whose Play subscription recorded a change to `PRODUCT_ID`. */
async function changedPlaySubscription() {
  const { organizationId, user } = await registerLocalPersonalOrg();
  const predecessorSubscriptionId = `GPA.old-${crypto.randomUUID()}`;
  const replacementSubscriptionId = `GPA.new-${crypto.randomUUID()}`;
  const now = Date.now();
  const initial = buildNativeWebhookEvent({
    appUserId: user.userId,
    at: now,
    organizationId,
    productId: "sync_team_5_monthly",
    store: "PLAY_STORE",
    subscriptionId: predecessorSubscriptionId,
  });
  await runRevenueCatWebhookWorkflow(db, initial);
  await runRevenueCatWebhookWorkflow(
    db,
    laterBareRevenueCatEvent(initial, now + 1_000, {
      new_product_id: PRODUCT_ID,
      type: "PRODUCT_CHANGE",
    }),
  );
  const lineage = {
    appUserId: user.userId,
    predecessorSubscriptionId,
    productId: PRODUCT_ID,
    replacementSubscriptionId,
  };
  return {
    organizationId,
    resolve: (forOrganizationId?: string) =>
      resolveVerifiedPlayReplacement({
        appUserId: user.userId,
        db,
        deps: playReplacementApiDeps(lineage),
        productId: PRODUCT_ID,
        replacementSubscriptionId,
        ...(forOrganizationId ? { organizationId: forOrganizationId } : {}),
      }),
    verified: {
      kind: "verified" as const,
      replacement: { ...lineage, organizationId },
    },
  };
}

const changeOf = (organizationId: string) =>
  and(
    eq(revenuecatWebhookEvents.organizationId, organizationId),
    eq(revenuecatWebhookEvents.eventType, "PRODUCT_CHANGE"),
  );

test("a Play replacement settles the recorded change of its own organization", async () => {
  const { organizationId, resolve, verified } = await changedPlaySubscription();
  expect(await resolve()).toEqual(verified);
  expect(await resolve(organizationId)).toEqual(verified);
  expect(await resolve(crypto.randomUUID())).toEqual({ kind: "none" });
  // Recorded before its destination product was known.
  await db
    .update(revenuecatWebhookEvents)
    .set({ outcome: "ignored", productId: null })
    .where(changeOf(organizationId));
  expect(await resolve()).toEqual(verified);
});

test.each([
  ["is being deleted", { status: "deleting" }],
  ["is billed to another customer", { providerCustomerId: "other" }],
  ["holds another subscription", { providerSubscriptionId: "other" }],
] as const)(
  "a Play replacement settles nothing when its organization %s",
  async (_name, billing) => {
    const { organizationId, resolve } = await changedPlaySubscription();
    await db
      .update(organizationBilling)
      .set(billing)
      .where(eq(organizationBilling.organizationId, organizationId));
    expect(await resolve()).toEqual({ kind: "none" });
  },
);

test.each([
  ["is another user's", { appUserId: "other" }],
  ["is not a product change", { eventType: "RENEWAL" }],
  ["names another subscription", { originalTransactionId: "other" }],
  ["is from another store", { store: "APP_STORE" }],
  ["is to another product", { productId: "other" }],
  ["was ignored with its product known", { outcome: "ignored" }],
] as const)(
  "a Play replacement settles nothing when the recorded event %s",
  async (_name, event) => {
    const { organizationId, resolve } = await changedPlaySubscription();
    await db
      .update(revenuecatWebhookEvents)
      .set(event)
      .where(changeOf(organizationId));
    expect(await resolve()).toEqual({ kind: "none" });
  },
);
