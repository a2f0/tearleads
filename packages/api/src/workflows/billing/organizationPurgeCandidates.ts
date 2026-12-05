import type {
  ApiDatabase,
  DatabaseSession,
} from "@tearleads/api-shared/postgres";
import {
  type OrganizationBillingStatus,
  operatorOrganization,
  organizationBilling,
} from "@tearleads/api-shared/schema";
import { and, asc, eq, isNull, lte, or, sql } from "drizzle-orm";

const DEFAULT_PURGE_LIMIT = 25;
const MAX_PURGE_LIMIT = 250;
/** A purge claim not renewed within this window is treated as abandoned. */
export const ORGANIZATION_PURGE_CLAIM_LEASE_MS = 5 * 60 * 1000;

/**
 * Shared terminal/due predicate for checkout and native-eligibility gates:
 * once a disabled organization reaches `purgeAfter`, no new purchase or
 * checkout attempt may begin, so active attempts can defer purge without
 * letting a caller postpone purge indefinitely.
 */
export function isOrganizationPurgeDue(
  billing: {
    readonly purgeAfter: Date | null;
    readonly status: OrganizationBillingStatus | null;
  },
  now: Date,
): boolean {
  return (
    billing.status === "disabled" &&
    billing.purgeAfter !== null &&
    billing.purgeAfter <= now
  );
}

export interface OrganizationPurgeClaim {
  readonly leaseId: string;
  readonly organizationId: string;
}

export function normalizeOrganizationPurgeLimit(
  limit: number | undefined,
): number {
  if (limit === undefined || !Number.isInteger(limit) || limit < 1) {
    return DEFAULT_PURGE_LIMIT;
  }
  return Math.min(limit, MAX_PURGE_LIMIT);
}

/**
 * Purge is never available for the operator organization, whose Admins
 * group confers root: purging it would delete the signed membership every
 * root check reads. Its designation gives it a billing entitlement that never
 * lapses; this keeps a lapse that happened anyway from destroying it.
 */
function availablePurgePredicate(now: Date) {
  const leaseExpiredAt = new Date(
    now.getTime() - ORGANIZATION_PURGE_CLAIM_LEASE_MS,
  );
  const isNotOperatorOrganization = sql`not exists (
    select 1 from ${operatorOrganization}
    where ${operatorOrganization.organizationId} = ${organizationBilling.organizationId}
  )`;
  return and(
    isNotOperatorOrganization,
    or(
      and(
        eq(organizationBilling.status, "disabled"),
        lte(organizationBilling.purgeAfter, now),
        or(
          isNull(organizationBilling.checkoutAttemptExpiresAt),
          lte(organizationBilling.checkoutAttemptExpiresAt, now),
        ),
      ),
      and(
        eq(organizationBilling.status, "deleting"),
        or(
          isNull(organizationBilling.purgeStartedAt),
          lte(organizationBilling.purgeStartedAt, leaseExpiredAt),
        ),
      ),
    ),
  );
}

/** Purges due in claim order; the idle billing probe embeds the same select. */
export function selectOrganizationPurgeCandidates(
  db: DatabaseSession,
  input: { readonly limit: number; readonly now: Date },
) {
  return db
    .select({ organizationId: organizationBilling.organizationId })
    .from(organizationBilling)
    .where(availablePurgePredicate(input.now))
    .orderBy(
      asc(organizationBilling.purgeAfter),
      asc(organizationBilling.purgeStartedAt),
      asc(organizationBilling.organizationId),
    )
    .limit(input.limit);
}

export async function listOrganizationPurgeCandidates(
  db: ApiDatabase,
  input: { readonly limit: number; readonly now: Date },
): Promise<string[]> {
  const rows = await selectOrganizationPurgeCandidates(db, input);
  return rows.map((row) => row.organizationId);
}

export async function claimOrganizationForPurge(
  db: ApiDatabase,
  organizationId: string,
  now: Date,
): Promise<OrganizationPurgeClaim | undefined> {
  const leaseId = crypto.randomUUID();
  const [claimed] = await db
    .update(organizationBilling)
    .set({
      purgeLeaseId: leaseId,
      purgeStartedAt: now,
      status: "deleting",
      updatedAt: now,
    })
    .where(
      and(
        eq(organizationBilling.organizationId, organizationId),
        availablePurgePredicate(now),
      ),
    )
    .returning({ organizationId: organizationBilling.organizationId });
  return claimed
    ? { leaseId, organizationId: claimed.organizationId }
    : undefined;
}

export async function renewOrganizationPurgeClaim(
  executor: DatabaseSession,
  claim: OrganizationPurgeClaim,
  now: Date,
): Promise<boolean> {
  const [renewed] = await executor
    .update(organizationBilling)
    .set({ purgeStartedAt: now, updatedAt: now })
    .where(
      and(
        eq(organizationBilling.organizationId, claim.organizationId),
        eq(organizationBilling.status, "deleting"),
        eq(organizationBilling.purgeLeaseId, claim.leaseId),
      ),
    )
    .returning({ organizationId: organizationBilling.organizationId });
  return renewed !== undefined;
}
