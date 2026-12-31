import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import { getSyncBillingTierForNativeProduct } from "@tearleads/validators/billing";
import { requestOrganizationStripeSeatSync } from "./stripe/stripeSeatState";

/**
 * Reconciles the provider-specific seat outbox after local seat accounting.
 * Neither a native subscription nor the operator organization has a Stripe
 * plan to size: the operator organization's entitlement has no provider, and
 * it licenses a seat per member, past the largest Stripe tier.
 */
export async function reconcileOrganizationStripeSeatState(input: {
  readonly executor: DatabaseSession;
  readonly hasStripeSubscription: boolean;
  readonly isOperator: boolean;
  readonly licensedSeatCount: number;
  readonly now: Date;
  readonly organizationId: string;
  readonly providerProductId: string | null;
  readonly seatPeriodKey: string;
}): Promise<void> {
  if (
    input.isOperator ||
    (!input.hasStripeSubscription &&
      getSyncBillingTierForNativeProduct(input.providerProductId))
  ) {
    return;
  }
  await requestOrganizationStripeSeatSync({
    desiredPaidCapacity: input.licensedSeatCount,
    desiredSeatPeriodKey: input.seatPeriodKey,
    executor: input.executor,
    licensedSeatCount: input.licensedSeatCount,
    now: input.now,
    organizationId: input.organizationId,
  });
}
