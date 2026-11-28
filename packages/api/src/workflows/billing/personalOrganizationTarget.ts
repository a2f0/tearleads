import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import { organizationBilling, users } from "@tearleads/api-shared/schema";
import { and, eq } from "drizzle-orm";

async function readUserPersonalTargetMatch(
  executor: DatabaseSession,
  userId: string,
  organizationId: string,
): Promise<"direct" | "purged_replacement" | "none"> {
  const [user] = await executor
    .select({ defaultOrganizationId: users.defaultOrganizationId })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  const defaultOrganizationId = user?.defaultOrganizationId;
  if (!defaultOrganizationId) return "none";
  if (defaultOrganizationId === organizationId) return "direct";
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
  return replacedBilling !== undefined ? "purged_replacement" : "none";
}

/**
 * Whether `organizationId` is the unfinalized replacement provisioned for
 * `userId`'s purged personal organization (`users.defaultOrganizationId`).
 */
export async function isPurgedPersonalOrganizationReplacement(
  executor: DatabaseSession,
  userId: string,
  organizationId: string,
): Promise<boolean> {
  return (
    (await readUserPersonalTargetMatch(executor, userId, organizationId)) ===
    "purged_replacement"
  );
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
  return (
    (await readUserPersonalTargetMatch(executor, userId, organizationId)) !==
    "none"
  );
}
