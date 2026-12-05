import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import {
  operatorOrganization,
  organizations,
  principalMembershipProjection,
  rootAuditEvents,
} from "@tearleads/api-shared/schema";
import { eq, type SQL, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { currentPrincipalStateHashSql } from "../principals/currentPrincipalStateSql";

/**
 * Whether `userId` holds root: it is an administrator in the designated
 * operator organization's reserved Admins group at that group's current signed
 * state. Root is that membership and nothing else, so it is granted and revoked
 * only by the organization's administrators' signed Admins commits, and with no
 * designated organization no identity holds it. Admins, unlike Members, can
 * read the organization's roster profiles, so every operator can name the
 * others.
 */
export function holdsRootSql(userId: AnyPgColumn | SQL | string): SQL<boolean> {
  // The outer `userId` appears only in the WHERE clause, so Postgres can plan
  // the `exists` as a semi-join: a root-only listing then starts from the
  // handful of operators instead of testing every identity.
  const membership = sql`exists (
    select 1
    from ${operatorOrganization}
    join ${organizations}
      on ${organizations.id} = ${operatorOrganization.organizationId}
    join ${principalMembershipProjection}
      on ${principalMembershipProjection.principalType} = 'group'
      and ${principalMembershipProjection.principalId} = ${organizations.adminGroupId}
      and ${principalMembershipProjection.role} = 'admin'
      and ${principalMembershipProjection.stateHash} = ${currentPrincipalStateHashSql(
        {
          principalId: sql`${principalMembershipProjection.principalId}`,
          principalType: sql`${principalMembershipProjection.principalType}`,
        },
      )}
    where ${principalMembershipProjection.userId} = ${userId}
  )`;
  // An update's `returning` strips the table from columns placed directly in
  // a selected expression, which would leave this subquery's `id` and
  // `user_id` ambiguous. Nested one level, every column stays qualified.
  return sql<boolean>`${membership}`.mapWith(Boolean);
}

/** The designated operator organization, or null when none is designated. */
export async function loadOperatorOrganizationId(
  executor: DatabaseSession,
): Promise<string | null> {
  const [row] = await executor
    .select({ organizationId: operatorOrganization.organizationId })
    .from(operatorOrganization)
    .limit(1);
  return row?.organizationId ?? null;
}

/**
 * The operator organization `userId` holds root through, or null when it
 * holds none. The `/root` gate applies that organization's two-factor
 * requirement to the session.
 */
export async function loadRootOperatorOrganizationId(
  executor: DatabaseSession,
  userId: string,
): Promise<string | null> {
  const [row] = await executor
    .select({ organizationId: operatorOrganization.organizationId })
    .from(operatorOrganization)
    .where(holdsRootSql(userId))
    .limit(1);
  return row?.organizationId ?? null;
}

/**
 * The operator organization whose reserved Admins group is `groupId`, or null
 * when it is any other group.
 */
async function loadOperatorOrganizationIdForAdminsGroup(
  executor: DatabaseSession,
  groupId: string,
): Promise<string | null> {
  const [row] = await executor
    .select({ organizationId: operatorOrganization.organizationId })
    .from(operatorOrganization)
    .innerJoin(
      organizations,
      eq(organizations.id, operatorOrganization.organizationId),
    )
    .where(eq(organizations.adminGroupId, groupId))
    .limit(1);
  return row?.organizationId ?? null;
}

/**
 * Records the root grants and revokes a group commit makes when it changes
 * the operator organization's Admins, in the commit's own transaction: a
 * `root.access.grant` for each identity it added and a `root.access.revoke`
 * for each it removed, with the commit's signer as the actor. Every group
 * commit holds its organization's read-model head lock by now, which the API
 * CLI's designation also takes before reading Admins, so a designation and an
 * Admins commit never miss each other's changes. Any other group records
 * nothing.
 */
export async function recordOperatorAdminsChanges(
  executor: DatabaseSession,
  input: {
    readonly currentUserIds: readonly string[];
    readonly groupId: string;
    readonly previousUserIds: readonly string[];
    readonly signerUserId: string;
  },
): Promise<void> {
  const previous = new Set(input.previousUserIds);
  const current = new Set(input.currentUserIds);
  const granted = [...current].filter((userId) => !previous.has(userId));
  const revoked = [...previous].filter((userId) => !current.has(userId));
  if (granted.length === 0 && revoked.length === 0) {
    return;
  }
  const organizationId = await loadOperatorOrganizationIdForAdminsGroup(
    executor,
    input.groupId,
  );
  if (organizationId === null) {
    return;
  }
  const event = (
    action: "root.access.grant" | "root.access.revoke",
    targetUserId: string,
  ) => ({
    action,
    actorUserId: input.signerUserId,
    targetOrganizationId: organizationId,
    targetUserId,
  });
  await executor
    .insert(rootAuditEvents)
    .values([
      ...granted.map((userId) => event("root.access.grant", userId)),
      ...revoked.map((userId) => event("root.access.revoke", userId)),
    ]);
}
