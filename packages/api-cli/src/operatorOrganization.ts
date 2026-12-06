import type {
  ApiDatabase,
  DatabaseSession,
} from "@tearleads/api-shared/postgres";
import {
  operatorOrganization,
  organizationBilling,
  organizationReadModelHeads,
  organizations,
  principalMembershipProjection,
  principalStates,
  rootAuditEvents,
  users,
} from "@tearleads/api-shared/schema";
import { and, desc, eq, sql } from "drizzle-orm";
import {
  assertBillingDesignatable,
  grantOperatorEntitlement,
  lapseReplacedOperatorOrganization,
} from "./operatorOrganizationBilling";

const ORGANIZATION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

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

interface OrganizationGroups {
  readonly adminGroupId: string;
  readonly memberGroupId: string;
}

async function loadGroups(
  executor: DatabaseSession,
  organizationId: string,
): Promise<OrganizationGroups | null> {
  const [organization] = await executor
    .select({
      adminGroupId: organizations.adminGroupId,
      memberGroupId: organizations.memberGroupId,
    })
    .from(organizations)
    .where(eq(organizations.id, organizationId))
    .limit(1);
  return organization ?? null;
}

/**
 * Refuses anyone's personal organization, which billing may replace and
 * which holds its owner's own data; the replacement provisioned for a purged
 * one, which its owner can make personal by finalizing it; and an unclaimed
 * native-subscription restore organization, which was provisioned so its
 * owner could bind a store subscription to it (a claimed one is already
 * refused by `assertBillingDesignatable` while provider-funded and cannot be
 * claimed again once cleared). An owner cannot be removed from their personal
 * organization's Admins, so a personal organization or its replacement would
 * give its owner root nobody could revoke. Called once the billing row is
 * locked: finalizing a replacement and claiming a restore lock it too, so
 * they serialize.
 */
async function assertNotPersonalOrganization(
  executor: DatabaseSession,
  organizationId: string,
): Promise<void> {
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
  const [replaced] = await executor
    .select({ organizationId: organizationBilling.organizationId })
    .from(organizationBilling)
    .where(eq(organizationBilling.replacementOrganizationId, organizationId))
    .limit(1);
  if (replaced) {
    throw new Error(
      `Organization ${organizationId} replaces the personal organization ${replaced.organizationId}; designate an organization created for operators`,
    );
  }
  const [restore] = await executor
    .select({
      nativeRestoreClaimedAt: organizationBilling.nativeRestoreClaimedAt,
      nativeRestoreUserId: organizationBilling.nativeRestoreUserId,
    })
    .from(organizationBilling)
    .where(eq(organizationBilling.organizationId, organizationId))
    .limit(1);
  if (restore?.nativeRestoreUserId && restore.nativeRestoreClaimedAt === null) {
    throw new Error(
      `Organization ${organizationId} is an unclaimed native-subscription restore organization for user ${restore.nativeRestoreUserId}; designate an organization created for operators`,
    );
  }
}

/**
 * Locks an organization's read-model head as every group commit does before
 * it changes a group, so the groups read here and the commits around it see
 * each other's changes. Taken before any billing row, in the order group
 * commits take them.
 */
async function lockOrganizationHead(
  executor: DatabaseSession,
  organizationId: string,
): Promise<void> {
  const [head] = await executor
    .select({ organizationId: organizationReadModelHeads.organizationId })
    .from(organizationReadModelHeads)
    .where(eq(organizationReadModelHeads.organizationId, organizationId))
    .for("update");
  if (!head) {
    throw new Error(`Organization ${organizationId} has no read-model head`);
  }
}

/**
 * The users in a group at its current signed state; with `adminsOnly`, only
 * those with the `admin` role. An organization's administrators hold root
 * while it is designated, and its members hold its sync seats.
 */
async function listCurrentGroupUserIds(
  executor: DatabaseSession,
  groupId: string,
  options: { readonly adminsOnly: boolean },
): Promise<Set<string>> {
  const [current] = await executor
    .select({ stateHash: principalStates.stateHash })
    .from(principalStates)
    .where(
      and(
        eq(principalStates.principalType, "group"),
        eq(principalStates.principalId, groupId),
      ),
    )
    .orderBy(desc(principalStates.version))
    .limit(1);
  if (!current) {
    return new Set();
  }
  const rows = await executor
    .select({ userId: principalMembershipProjection.userId })
    .from(principalMembershipProjection)
    .where(
      and(
        eq(principalMembershipProjection.principalType, "group"),
        eq(principalMembershipProjection.principalId, groupId),
        eq(principalMembershipProjection.stateHash, current.stateHash),
        ...(options.adminsOnly
          ? [eq(principalMembershipProjection.role, "admin")]
          : []),
      ),
    );
  return new Set(rows.map((row) => row.userId));
}

interface DesignationSubjects {
  /** Who administers the organization being designated. */
  readonly adminIds: ReadonlySet<string>;
  /** Who is a member of it, and so gets a sync seat. */
  readonly memberIds: ReadonlySet<string>;
  /** Who administers the organization it replaces. */
  readonly previousAdminIds: ReadonlySet<string>;
}

/**
 * Checks and locks both organizations a designation changes and reads their
 * groups. Read-model heads are locked before the billing row, in the order
 * group commits take them, so a concurrent Admins or Members commit either
 * lands first and is read here or waits for the designation to commit.
 */
async function lockDesignationSubjects(
  executor: DatabaseSession,
  input: {
    readonly now: Date;
    readonly organizationId: string;
    readonly previousOrganizationId: string | null;
  },
): Promise<DesignationSubjects> {
  const { now, organizationId, previousOrganizationId } = input;
  const groups = await loadGroups(executor, organizationId);
  if (!groups) {
    throw new Error(`No organization is registered with ID ${organizationId}`);
  }
  const previousGroups =
    previousOrganizationId === null
      ? null
      : await loadGroups(executor, previousOrganizationId);

  const lockedOrganizationIds = [organizationId];
  if (previousOrganizationId !== null) {
    lockedOrganizationIds.push(previousOrganizationId);
  }
  for (const lockedId of lockedOrganizationIds.sort()) {
    await lockOrganizationHead(executor, lockedId);
  }
  await assertBillingDesignatable(executor, organizationId, now);
  await assertNotPersonalOrganization(executor, organizationId);
  return {
    adminIds: await listCurrentGroupUserIds(executor, groups.adminGroupId, {
      adminsOnly: true,
    }),
    memberIds: await listCurrentGroupUserIds(executor, groups.memberGroupId, {
      adminsOnly: false,
    }),
    previousAdminIds:
      previousGroups === null
        ? new Set()
        : await listCurrentGroupUserIds(executor, previousGroups.adminGroupId, {
            adminsOnly: true,
          }),
  };
}

/**
 * Records the designation under `designationId`, with a grant for every
 * administrator who gains root and a revoke for every one who loses it.
 */
async function recordDesignation(
  executor: DatabaseSession,
  input: DesignationSubjects & {
    readonly designationId: string;
    readonly now: Date;
    readonly organizationId: string;
    readonly previousOrganizationId: string | null;
  },
): Promise<{ grantedUserIds: string[]; revokedUserIds: string[] }> {
  const { adminIds, now, organizationId, previousAdminIds } = input;
  const grantedUserIds = [...adminIds]
    .filter((userId) => !previousAdminIds.has(userId))
    .sort();
  const revokedUserIds = [...previousAdminIds]
    .filter((userId) => !adminIds.has(userId))
    .sort();
  await executor.insert(rootAuditEvents).values([
    {
      action: "root.operatorOrganization.designate",
      actorUserId: null,
      id: input.designationId,
      occurredAt: now,
      targetOrganizationId: organizationId,
    },
    ...grantedUserIds.map((userId) => ({
      action: "root.access.grant" as const,
      actorUserId: null,
      occurredAt: now,
      targetOrganizationId: organizationId,
      targetUserId: userId,
    })),
    ...revokedUserIds.map((userId) => ({
      action: "root.access.revoke" as const,
      actorUserId: null,
      occurredAt: now,
      targetOrganizationId: input.previousOrganizationId,
      targetUserId: userId,
    })),
  ]);
  return { grantedUserIds, revokedUserIds };
}

/**
 * Makes `organizationId` the operator organization, whose administrators hold
 * root. In one transaction it serializes with other designations, gives the
 * organization an entitlement that never lapses with a sync seat for every
 * member, lapses a replaced one, and records the designation with a grant for
 * every administrator who gains root and a revoke for every one who loses it.
 * Designating the current organization again changes and records nothing.
 */
export async function designateOperatorOrganization(
  db: ApiDatabase,
  request: DesignationRequest,
  now: Date = new Date(),
): Promise<DesignationOutcome> {
  const { organizationId } = request;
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
    if (previousOrganizationId === organizationId) {
      return { kind: "unchanged", organizationId };
    }
    if (previousOrganizationId !== null && !request.replace) {
      throw new Error(
        `Organization ${previousOrganizationId} is the operator organization; pass --replace to designate ${organizationId} instead`,
      );
    }
    const subjects = await lockDesignationSubjects(tx, {
      now,
      organizationId,
      previousOrganizationId,
    });
    // Names the designation in the seat ledger as well as the audit trail.
    const designationId = crypto.randomUUID();

    await tx
      .insert(operatorOrganization)
      .values({ designatedAt: now, organizationId })
      .onConflictDoUpdate({
        set: { designatedAt: now, organizationId },
        target: operatorOrganization.singleton,
      });
    await grantOperatorEntitlement(tx, {
      memberIds: [...subjects.memberIds].sort(),
      now,
      organizationId,
      sourceId: designationId,
    });
    if (previousOrganizationId !== null) {
      await lapseReplacedOperatorOrganization(tx, {
        now,
        organizationId: previousOrganizationId,
        sourceId: designationId,
      });
    }
    const changes = await recordDesignation(tx, {
      ...subjects,
      designationId,
      now,
      organizationId,
      previousOrganizationId,
    });
    return {
      ...changes,
      kind: "designated",
      organizationId,
      previousOrganizationId,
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
