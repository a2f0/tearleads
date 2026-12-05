import type {
  ApiDatabase,
  DatabaseSession,
} from "@tearleads/api-shared/postgres";
import {
  operatorOrganization,
  organizationBilling,
  organizationBillingStripeSeats,
  organizationReadModelHeads,
  organizations,
  principalMembershipProjection,
  principalStates,
  rootAuditEvents,
  users,
} from "@tearleads/api-shared/schema";
import { and, desc, eq, isNotNull, sql } from "drizzle-orm";

const ORGANIZATION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/**
 * How long a replaced operator organization keeps read access before it may
 * be purged: the API's grace for any lapsed organization
 * (`LAPSED_BILLING_PURGE_GRACE_MS`), during which its administrators can
 * subscribe to keep it.
 */
const REPLACED_ORGANIZATION_PURGE_GRACE_MS = 30 * 24 * 60 * 60 * 1000;

interface DesignationRequest {
  readonly organizationId: string;
  /** Allows replacing an organization that is already designated. */
  readonly replace: boolean;
}

type DesignationOutcome =
  | { readonly kind: "unchanged"; readonly organizationId: string }
  | {
      readonly grantedUserIds: readonly string[];
      readonly kind: "designated";
      readonly organizationId: string;
      readonly previousOrganizationId: string | null;
      readonly revokedUserIds: readonly string[];
    };

export function parseDesignateOperatorOrganizationArgs(
  args: readonly string[],
): DesignationRequest {
  let organizationId: string | undefined;
  let replace = false;
  for (const arg of args) {
    if (arg === "--replace") {
      replace = true;
    } else if (arg.startsWith("-") || organizationId !== undefined) {
      throw new Error(`Unknown argument: ${arg}`);
    } else {
      organizationId = arg;
    }
  }
  if (organizationId === undefined) {
    throw new Error("An organization ID is required");
  }
  if (!ORGANIZATION_ID_PATTERN.test(organizationId)) {
    throw new Error("Expected a lowercase organization UUID");
  }
  return { organizationId, replace };
}

/**
 * Refuses an organization that cannot carry root: one that does not exist,
 * anyone's personal organization (which billing may replace and whose
 * owner's own data it holds), one being or already purged, and one funded by
 * a payment provider, whose subscription could lapse and take root with it.
 */
async function assertDesignatable(
  executor: DatabaseSession,
  organizationId: string,
  now: Date,
): Promise<void> {
  const [organization] = await executor
    .select({ id: organizations.id })
    .from(organizations)
    .where(eq(organizations.id, organizationId))
    .limit(1);
  if (!organization) {
    throw new Error(`No organization is registered with ID ${organizationId}`);
  }
  const [owner] = await executor
    .select({ id: users.id })
    .from(users)
    .where(eq(users.defaultOrganizationId, organizationId))
    .limit(1);
  if (owner) {
    throw new Error(
      `Organization ${organizationId} is the personal organization of user ${owner.id}; designate an organization created for operators`,
    );
  }
  const [billing] = await executor
    .select({
      checkoutAttemptExpiresAt: organizationBilling.checkoutAttemptExpiresAt,
      provider: organizationBilling.provider,
      providerCustomerId: organizationBilling.providerCustomerId,
      providerSubscriptionId: organizationBilling.providerSubscriptionId,
      status: organizationBilling.status,
    })
    .from(organizationBilling)
    .where(eq(organizationBilling.organizationId, organizationId))
    .limit(1);
  if (!billing) {
    throw new Error(`Organization ${organizationId} has no billing row`);
  }
  if (billing.status === "deleting" || billing.status === "purged") {
    throw new Error(
      `Organization ${organizationId} is ${billing.status}; designate a live organization`,
    );
  }
  const [stripeSubscription] = await executor
    .select({ id: organizationBillingStripeSeats.id })
    .from(organizationBillingStripeSeats)
    .where(
      and(
        eq(organizationBillingStripeSeats.organizationId, organizationId),
        isNotNull(organizationBillingStripeSeats.subscriptionId),
      ),
    )
    .limit(1);
  if (
    billing.provider !== null ||
    billing.providerCustomerId !== null ||
    billing.providerSubscriptionId !== null ||
    stripeSubscription !== undefined ||
    (billing.checkoutAttemptExpiresAt !== null &&
      billing.checkoutAttemptExpiresAt > now)
  ) {
    throw new Error(
      `Organization ${organizationId} has a payment provider subscription or checkout; cancel it before designating the organization`,
    );
  }
}

/**
 * Locks an organization's read-model head as every group commit does before
 * it changes a group, so the Admins read here and the commits around it see
 * each other's changes.
 */
async function lockOrganizationHead(
  executor: DatabaseSession,
  organizationId: string,
): Promise<void> {
  await executor
    .select({ organizationId: organizationReadModelHeads.organizationId })
    .from(organizationReadModelHeads)
    .where(eq(organizationReadModelHeads.organizationId, organizationId))
    .for("update");
}

/**
 * The administrators in an organization's reserved Admins group at its
 * current signed state: the identities that hold root while it is designated.
 */
async function listCurrentAdminIds(
  executor: DatabaseSession,
  organizationId: string,
): Promise<Set<string>> {
  const [admins] = await executor
    .select({
      principalId: principalStates.principalId,
      stateHash: principalStates.stateHash,
    })
    .from(principalStates)
    .innerJoin(
      organizations,
      eq(organizations.adminGroupId, principalStates.principalId),
    )
    .where(
      and(
        eq(organizations.id, organizationId),
        eq(principalStates.principalType, "group"),
      ),
    )
    .orderBy(desc(principalStates.version))
    .limit(1);
  if (!admins) {
    return new Set();
  }
  const rows = await executor
    .select({ userId: principalMembershipProjection.userId })
    .from(principalMembershipProjection)
    .where(
      and(
        eq(principalMembershipProjection.principalType, "group"),
        eq(principalMembershipProjection.principalId, admins.principalId),
        eq(principalMembershipProjection.stateHash, admins.stateHash),
        eq(principalMembershipProjection.role, "admin"),
      ),
    );
  return new Set(rows.map((row) => row.userId));
}

/**
 * An entitlement that never lapses: `active` with no paid period, provider,
 * or trial. Checkout, trials, and native purchases all refuse an active
 * organization, so nothing but another designation moves it.
 */
async function grantOperatorEntitlement(
  executor: DatabaseSession,
  organizationId: string,
  now: Date,
): Promise<void> {
  await executor
    .update(organizationBilling)
    .set({
      currentPeriodEndsAt: null,
      currentPeriodStartsAt: null,
      disabledAt: null,
      purgeAfter: null,
      status: "active",
      trialEndsAt: null,
      trialExpiryAttemptCount: 0,
      trialExpiryLastError: null,
      trialExpiryNextAttemptAt: null,
      updatedAt: now,
    })
    .where(eq(organizationBilling.organizationId, organizationId));
}

/** Ends a replaced organization's entitlement as any lapse does. */
async function lapseOperatorEntitlement(
  executor: DatabaseSession,
  organizationId: string,
  now: Date,
): Promise<void> {
  await executor
    .update(organizationBilling)
    .set({
      disabledAt: now,
      purgeAfter: new Date(
        now.getTime() + REPLACED_ORGANIZATION_PURGE_GRACE_MS,
      ),
      status: "disabled",
      updatedAt: now,
    })
    .where(eq(organizationBilling.organizationId, organizationId));
}

/**
 * Makes `organizationId` the operator organization, whose administrators hold
 * root. In one transaction it serializes with other designations, gives the
 * organization an entitlement that never lapses, lapses a replaced one, and
 * records the designation with a grant for every administrator who gains root
 * and a revoke for every one who loses it. Designating the current
 * organization again changes and records nothing.
 */
export async function designateOperatorOrganization(
  db: ApiDatabase,
  request: DesignationRequest,
  now: Date = new Date(),
): Promise<DesignationOutcome> {
  return db.transaction(async (tx) => {
    // Reads (every root check) proceed; a concurrent designation waits.
    await tx.execute(
      sql`lock table ${operatorOrganization} in share row exclusive mode`,
    );
    const [current] = await tx
      .select({ organizationId: operatorOrganization.organizationId })
      .from(operatorOrganization)
      .limit(1);
    const previousOrganizationId = current?.organizationId ?? null;
    if (previousOrganizationId === request.organizationId) {
      return { kind: "unchanged", organizationId: request.organizationId };
    }
    if (previousOrganizationId !== null && !request.replace) {
      throw new Error(
        `Organization ${previousOrganizationId} is the operator organization; pass --replace to designate ${request.organizationId} instead`,
      );
    }
    await assertDesignatable(tx, request.organizationId, now);

    const lockedOrganizationIds = [request.organizationId];
    if (previousOrganizationId !== null) {
      lockedOrganizationIds.push(previousOrganizationId);
    }
    for (const organizationId of lockedOrganizationIds.sort()) {
      await lockOrganizationHead(tx, organizationId);
    }
    const previousAdminIds =
      previousOrganizationId === null
        ? new Set<string>()
        : await listCurrentAdminIds(tx, previousOrganizationId);
    const adminIds = await listCurrentAdminIds(tx, request.organizationId);

    await tx
      .insert(operatorOrganization)
      .values({ designatedAt: now, organizationId: request.organizationId })
      .onConflictDoUpdate({
        set: { designatedAt: now, organizationId: request.organizationId },
        target: operatorOrganization.singleton,
      });
    await grantOperatorEntitlement(tx, request.organizationId, now);
    if (previousOrganizationId !== null) {
      await lapseOperatorEntitlement(tx, previousOrganizationId, now);
    }

    const grantedUserIds = [...adminIds]
      .filter((userId) => !previousAdminIds.has(userId))
      .sort();
    const revokedUserIds = [...previousAdminIds]
      .filter((userId) => !adminIds.has(userId))
      .sort();
    await tx.insert(rootAuditEvents).values([
      {
        action: "root.operatorOrganization.designate",
        actorUserId: null,
        occurredAt: now,
        targetOrganizationId: request.organizationId,
      },
      ...grantedUserIds.map((userId) => ({
        action: "root.access.grant" as const,
        actorUserId: null,
        occurredAt: now,
        targetOrganizationId: request.organizationId,
        targetUserId: userId,
      })),
      ...revokedUserIds.map((userId) => ({
        action: "root.access.revoke" as const,
        actorUserId: null,
        occurredAt: now,
        targetOrganizationId: previousOrganizationId,
        targetUserId: userId,
      })),
    ]);
    return {
      grantedUserIds,
      kind: "designated",
      organizationId: request.organizationId,
      previousOrganizationId,
      revokedUserIds,
    };
  });
}

export function formatDesignationOutcome(outcome: DesignationOutcome): string {
  if (outcome.kind === "unchanged") {
    return `Organization ${outcome.organizationId} was already the operator organization.`;
  }
  const lines = [
    `Organization ${outcome.organizationId} is now the operator organization; its administrators hold root.`,
    `Granted root: ${outcome.grantedUserIds.length === 0 ? "none" : outcome.grantedUserIds.join(", ")}`,
  ];
  if (outcome.previousOrganizationId !== null) {
    lines.push(
      `Revoked root: ${outcome.revokedUserIds.length === 0 ? "none" : outcome.revokedUserIds.join(", ")}`,
      `Organization ${outcome.previousOrganizationId} no longer confers root; its sync entitlement has lapsed, and it will be purged after the grace period unless its administrators subscribe.`,
    );
  }
  return lines.join("\n");
}
