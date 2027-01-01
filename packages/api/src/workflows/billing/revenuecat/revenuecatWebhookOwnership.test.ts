import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { updateOrganizationBillingRow } from "../../../../test/helpers/billing/billingRouteFixtures";
import {
  readWebhookEventOutcome,
  registerPersonalOrganization,
} from "../../../../test/helpers/billing/revenuecatTransferFixtures";
import { withMutedConsoleError } from "../../../../test/helpers/billing/revenuecatWebhook";
import { buildNativeWebhookEvent } from "../../../../test/helpers/billing/revenuecatWorkflowFixtures";
import { runRevenueCatWebhookWorkflow } from "./revenuecatWebhook";

test("a stale lifecycle grant for a moved subscription is ignored", async () => {
  await withMutedConsoleError(async (alert) => {
    const previous = await registerPersonalOrganization();
    const destination = await registerPersonalOrganization();
    const subscriptionId = `native-${crypto.randomUUID()}`;
    await updateOrganizationBillingRow(destination.organizationId, {
      provider: "revenuecat",
      providerSubscriptionId: subscriptionId,
      status: "active",
    });
    const now = Date.now();
    const event = {
      ...buildNativeWebhookEvent({
        appUserId: previous.user.userId,
        at: now,
        organizationId: previous.organizationId,
        store: "APP_STORE",
        subscriptionId,
      }),
      expiration_at_ms: now + 60_000,
    };

    expect(
      await runRevenueCatWebhookWorkflow(db, event, new Date(now)),
    ).toEqual({
      reason:
        "Native purchases may only fund the buyer's personal organization",
      status: "ignored",
    });
    expect(await readWebhookEventOutcome(event.id)).toBe("ignored");
    expect(
      await runRevenueCatWebhookWorkflow(db, event, new Date(now)),
    ).toEqual({
      status: "duplicate",
    });
    expect(alert).toHaveBeenCalledTimes(1);
  });
});
