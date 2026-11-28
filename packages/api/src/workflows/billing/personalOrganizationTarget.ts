import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import { organizationBilling, users } from "@tearleads/api-shared/schema";
import { and, eq } from "drizzle-orm";

/**
 * Whether `organizationId` is the unfinalized replacement provisioned for
 * `userId`'s purged personal organization (`users.defaultOrganizationId`).
 *
 * Replacement finalization requires the replacement org to become sync-eligible
 * before `users.defaultOrganizationId` switches over, so native purchase
 * preflight, webhook buyer policy, and native subscription claims must recognize
 * this linked replacement as the user's personal recovery target.
 */
export async function isPurgedPersonalOrganizationReplacement(
  executor: DatabaseSession,
  userId: string,
  organizationId: string,
): Promise<boolean> {
  const [user] = await executor
    .select({ defaultOrganizationId: users.defaultOrganizationId })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  const replacedOrganizationId = user?.defaultOrganizationId;
  if (!replacedOrganizationId || replacedOrganizationId === organizationId) {
    return false;
  }
  const [replacedBilling] = await executor
    .select({ organizationId: organizationBilling.organizationId })
    .from(organizationBilling)
    .where(
      and(
        eq(organizationBilling.organizationId, replacedOrganizationId),
        eq(organizationBilling.status, "purged"),
        eq(organizationBilling.replacementOrganizationId, organizationId),
      ),
    )
    .limit(1);
  return replacedBilling !== undefined;
}

/**
 * Whether `organizationId` is `userId`'s current personal organization or the
 * linked replacement provisioned for their purged personal organization.
 */
export async function isBuyerPersonalOrPurgedReplacementOrganization(
  executor: DatabaseSession,
  userId: string,
  organizationId: string,
): Promise<boolean> {
  const [user] = await executor
    .select({ defaultOrganizationId: users.defaultOrganizationId })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  const defaultOrganizationId = user?.defaultOrganizationId;
  if (!defaultOrganizationId) return false;
  if (defaultOrganizationId === organizationId) return true;
  const [replacedBilling] = await executor
    .select({ organizationId: organizationBilling.organizationId })
    .from(organizationBilling)
    .where(
      and(
        eq(organizationBilling.organizationId, defaultOrganizationId),
        eq(organizationBilling.status, "purged"),
        eq(organizationBilling.replacementOrganizationId, organizationId),
      ),
    )
    .limit(1);
  return replacedBilling !== undefined;
}
