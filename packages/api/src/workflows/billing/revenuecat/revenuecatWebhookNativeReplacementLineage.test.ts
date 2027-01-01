import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { revenuecatWebhookEvents } from "@tearleads/api-shared/schema";
import { eq } from "drizzle-orm";
import { registerBillingOrg } from "../../../../test/helpers/billing/billingRouteFixtures";
import { playReplacementApiDeps } from "../../../../test/helpers/billing/revenuecatPlayReplacement";
import {
  expectRevenueCatApplied,
  expectUnclaimedRetry,
  laterRevenueCatEvent,
  nativePlayEvent,
  readOrganizationBilling,
} from "../../../../test/helpers/billing/revenuecatWebhook";
import { applyNativePlayPurchase } from "../../../../test/helpers/billing/revenuecatWorkflowFixtures";

const NATIVE_BINDING_CONFLICT_REASON =
  "Native event conflicts with an existing native subscription";

test.each(["RENEWAL", "EXPIRATION"] as const)(
  "a stale Play replacement-token %s cannot mutate a newer binding",
  async (type) => {
    const { organizationId, user: admin } = await registerBillingOrg();
    const now = Date.now();
    const initialToken = `initial_${crypto.randomUUID()}`;
    const oldReplacementToken = `old_replacement_${crypto.randomUUID()}`;
    const currentToken = `current_${crypto.randomUUID()}`;
    const initial = await applyNativePlayPurchase({
      appUserId: admin.userId,
      eventTimestamp: now,
      organizationId,
      subscriptionId: initialToken,
    });

    const productChange = laterRevenueCatEvent(initial, now + 1, {
      new_product_id: "sync_team_5_monthly",
      original_transaction_id: initialToken,
      type: "PRODUCT_CHANGE",
    });
    await expectRevenueCatApplied(productChange, organizationId);
    const [changeAudit] = await db
      .select({
        sourceSubscriptionId:
          revenuecatWebhookEvents.sourceOriginalTransactionId,
      })
      .from(revenuecatWebhookEvents)
      .where(eq(revenuecatWebhookEvents.eventId, productChange.id));
    expect(changeAudit?.sourceSubscriptionId).toBe(initialToken);

    await expectRevenueCatApplied(
      nativePlayEvent({
        appUserId: admin.userId,
        eventTimestamp: now + 2,
        organizationId,
        productId: "sync_team_5_monthly",
        subscriptionId: oldReplacementToken,
        type: "RENEWAL",
      }),
      organizationId,
      {
        revenuecat: playReplacementApiDeps({
          appUserId: admin.userId,
          predecessorSubscriptionId: initialToken,
          productId: "sync_team_5_monthly",
          replacementSubscriptionId: oldReplacementToken,
        }),
      },
    );
    await expectRevenueCatApplied(
      nativePlayEvent({
        appUserId: admin.userId,
        eventTimestamp: now + 3,
        organizationId,
        productId: "sync_team_5_monthly",
        subscriptionId: oldReplacementToken,
        type: "EXPIRATION",
      }),
      organizationId,
    );
    await applyNativePlayPurchase({
      appUserId: admin.userId,
      eventTimestamp: now + 4,
      organizationId,
      subscriptionId: currentToken,
    });

    const stale = nativePlayEvent({
      appUserId: admin.userId,
      eventTimestamp: now + 5,
      organizationId,
      productId: "sync_team_5_monthly",
      subscriptionId: oldReplacementToken,
      type,
    });
    await expectUnclaimedRetry(stale, NATIVE_BINDING_CONFLICT_REASON);
    expect(await readOrganizationBilling(organizationId)).toMatchObject({
      providerProductId: "sync_solo_monthly",
      providerSubscriptionId: currentToken,
      status: "active",
    });
  },
);
