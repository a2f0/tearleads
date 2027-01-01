import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  organizationBilling,
  revenuecatWebhookEvents,
} from "@tearleads/api-shared/schema";
import { eq } from "drizzle-orm";
import {
  registerPersonalOrganization,
  seedActiveNativeBillingRow,
} from "../../../test/helpers/billing/revenuecatTransferFixtures";
import {
  buildNativeClaimSubscription,
  claimNativeSubscription,
} from "../../../test/helpers/billing/stripeWorkflowFixtures";

test("an exact-token claim cannot supply missing durable native-store identity", async () => {
  const { organizationId, user } = await registerPersonalOrganization();
  const subscriptionId = `GPA.${crypto.randomUUID()}`;
  const eventId = crypto.randomUUID();
  await seedActiveNativeBillingRow({
    organizationId,
    subscriptionId,
    userId: user.userId,
  });
  const billingBefore = await db
    .select()
    .from(organizationBilling)
    .where(eq(organizationBilling.organizationId, organizationId));
  await expect(
    claimNativeSubscription({
      appUserId: user.userId,
      auditEvent: { eventId, eventTimestamp: new Date() },
      organizationId,
      sourceId: eventId,
      subscription: buildNativeClaimSubscription(subscriptionId),
    }),
  ).rejects.toMatchObject({ status: 409 });
  expect(
    await db
      .select()
      .from(organizationBilling)
      .where(eq(organizationBilling.organizationId, organizationId)),
  ).toEqual(billingBefore);
  expect(
    await db
      .select()
      .from(revenuecatWebhookEvents)
      .where(eq(revenuecatWebhookEvents.eventId, eventId)),
  ).toEqual([]);
});
