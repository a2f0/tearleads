import type {
  ApiDatabase,
  DatabaseSession,
} from "@tearleads/api-shared/postgres";
import {
  organizationBilling,
  organizationBillingStripeSeats,
} from "@tearleads/api-shared/schema";
import type { RootOrganizationDetailResponse } from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import { serializeOrganizationBillingHistory } from "../../billing/organizationBilling";
import { pickFields } from "../../utils/pickFields";
import { loadOrganizationBillingHistory } from "../billing/organizationBillingHistory";
import { loadRootOrganizationOverview } from "./organizationOverview";
import { getRootOrganization } from "./organizations";

async function loadBilling(executor: DatabaseSession, organizationId: string) {
  const [row] = await executor
    .select()
    .from(organizationBilling)
    .where(eq(organizationBilling.organizationId, organizationId))
    .limit(1);
  if (!row) return null;
  return {
    ...pickFields(row, [
      "status",
      "provider",
      "seatCount",
      "providerCustomerId",
      "providerSubscriptionId",
      "providerProductId",
      "providerTransactionId",
      "entitlementId",
    ]),
    trialEndsAt: row.trialEndsAt?.toISOString() ?? null,
    currentPeriodStartsAt: row.currentPeriodStartsAt?.toISOString() ?? null,
    currentPeriodEndsAt: row.currentPeriodEndsAt?.toISOString() ?? null,
    disabledAt: row.disabledAt?.toISOString() ?? null,
    purgeAfter: row.purgeAfter?.toISOString() ?? null,
    purgedAt: row.purgedAt?.toISOString() ?? null,
    purgeStartedAt: row.purgeStartedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
async function loadStripe(executor: DatabaseSession, organizationId: string) {
  const [row] = await executor
    .select()
    .from(organizationBillingStripeSeats)
    .where(eq(organizationBillingStripeSeats.organizationId, organizationId))
    .limit(1);
  if (!row) return null;
  return {
    ...pickFields(row, [
      "customerId",
      "subscriptionId",
      "subscriptionItemId",
      "priceId",
      "lastInvoiceId",
      "desiredPaidCapacity",
      "desiredRenewalQuantity",
      "appliedPaidCapacity",
      "observedQuantity",
      "attemptCount",
      "lastError",
    ]),
    lastSyncedAt: row.lastSyncedAt?.toISOString() ?? null,
    nextAttemptAt: row.nextAttemptAt?.toISOString() ?? null,
  };
}
/** Operator reads expose persisted state and never reconcile or mutate billing. */
export function loadRootOrganizationDetail(
  db: ApiDatabase,
  organizationId: string,
): Promise<RootOrganizationDetailResponse | null> {
  return db.transaction(async (tx) => {
    const organization = await getRootOrganization(tx, organizationId);
    if (!organization) return null;
    const overview = await loadRootOrganizationOverview(tx, organizationId);
    if (!overview) return null;
    return {
      organization,
      overview,
      billing: await loadBilling(tx, organizationId),
      stripe: await loadStripe(tx, organizationId),
      history: serializeOrganizationBillingHistory(
        organizationId,
        await loadOrganizationBillingHistory(tx, organizationId),
      ).entries,
    };
  });
}
