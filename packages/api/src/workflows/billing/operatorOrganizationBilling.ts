import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import { operatorOrganization } from "@tearleads/api-shared/schema";
import { eq } from "drizzle-orm";

/** Why a payment provider's event leaves the operator organization alone. */
export const OPERATOR_ORGANIZATION_BILLING_REASON =
  "The operator organization's entitlement is set by designation, not by a payment provider";

/**
 * Whether `organizationId` is the designated operator organization, whose
 * entitlement never lapses: a provider event applied to it would replace that
 * entitlement with a paid period that can lapse, and with it the sync that
 * every Admins commit (and so every root grant) needs. Call it once the
 * organization's billing row is locked. Designation locks that row too, so
 * either it committed first and is seen here, or it waits for the event and
 * then refuses the provider binding the event wrote.
 */
export async function isOperatorOrganization(
  executor: DatabaseSession,
  organizationId: string,
): Promise<boolean> {
  const [row] = await executor
    .select({ organizationId: operatorOrganization.organizationId })
    .from(operatorOrganization)
    .where(eq(operatorOrganization.organizationId, organizationId))
    .limit(1);
  return row !== undefined;
}
