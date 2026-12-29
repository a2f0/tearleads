import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import {
  organizations,
  principalMembershipProjection,
  users,
} from "@tearleads/api-shared/schema";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { OrganizationTwoFactorRequiredError } from "../../utils/requestTwoFactorStanding";
import { requireDirectOrganizationAccess } from "../organizations/access";
import { OrganizationManagerError } from "../organizations/errors";
import { listUsersReachableFromCurrentGroup } from "../organizations/principalReachability";
import { currentPrincipalStateHashSql } from "../principals/currentPrincipalStateSql";

export interface TransparencyMonitorScope {
  readonly authorizedOrganizationIds: ReadonlySet<string>;
  readonly authorizedUserIds: ReadonlySet<string>;
}

interface CandidateOrganizationGroups {
  readonly adminGroupId: string;
  readonly memberGroupId: string;
}

async function loadCandidateOrganizationsForCaller(
  executor: DatabaseSession,
  callerUserId: string,
): Promise<Map<string, CandidateOrganizationGroups>> {
  const member = principalMembershipProjection;
  const rows = await executor
    .select({
      adminGroupId: organizations.adminGroupId,
      memberGroupId: organizations.memberGroupId,
      organizationId: organizations.id,
    })
    .from(organizations)
    .innerJoin(
      member,
      and(
        eq(member.principalType, "group"),
        or(
          eq(member.principalId, organizations.adminGroupId),
          eq(member.principalId, organizations.memberGroupId),
        ),
        eq(member.userId, callerUserId),
        eq(
          member.stateHash,
          currentPrincipalStateHashSql({
            principalId: sql`${member.principalId}`,
            principalType: sql`'group'`,
          }),
        ),
      ),
    );
  const byOrgId = new Map<string, CandidateOrganizationGroups>();
  for (const row of rows) {
    if (!byOrgId.has(row.organizationId)) {
      byOrgId.set(row.organizationId, {
        adminGroupId: row.adminGroupId,
        memberGroupId: row.memberGroupId,
      });
    }
  }
  return byOrgId;
}

async function findPeerCandidateOrganizationIds(
  executor: DatabaseSession,
  candidateByOrgId: ReadonlyMap<string, CandidateOrganizationGroups>,
  peerUserIds: readonly string[],
): Promise<Set<string>> {
  const peerOrgIds = new Set<string>();
  if (peerUserIds.length === 0) {
    return peerOrgIds;
  }
  const groupToOrgId = new Map<string, string>();
  for (const [orgId, groups] of candidateByOrgId) {
    groupToOrgId.set(groups.adminGroupId, orgId);
    groupToOrgId.set(groups.memberGroupId, orgId);
  }
  const member = principalMembershipProjection;
  const rows = await executor
    .select({ principalId: member.principalId })
    .from(member)
    .innerJoin(users, eq(users.id, member.userId))
    .where(
      and(
        eq(member.principalType, "group"),
        inArray(member.principalId, [...groupToOrgId.keys()]),
        inArray(member.userId, [...peerUserIds]),
        isNull(users.deletedAt),
        eq(
          member.stateHash,
          currentPrincipalStateHashSql({
            principalId: sql`${member.principalId}`,
            principalType: sql`'group'`,
          }),
        ),
      ),
    );
  for (const row of rows) {
    const orgId = groupToOrgId.get(row.principalId);
    if (orgId !== undefined) {
      peerOrgIds.add(orgId);
    }
  }
  return peerOrgIds;
}

async function tryVerifyOrganizationAccess(
  executor: DatabaseSession,
  organizationId: string,
  callerUserId: string,
): Promise<Awaited<ReturnType<typeof requireDirectOrganizationAccess>> | null> {
  try {
    return await requireDirectOrganizationAccess({
      executor,
      organizationId,
      userId: callerUserId,
    });
  } catch (error) {
    if (
      error instanceof OrganizationManagerError ||
      error instanceof OrganizationTwoFactorRequiredError
    ) {
      return null;
    }
    throw error;
  }
}

async function collectVerifiedPeers(
  executor: DatabaseSession,
  groups: CandidateOrganizationGroups,
  peerUserIdSet: ReadonlySet<string>,
  authorizedUserIds: Set<string>,
): Promise<void> {
  const [admins, members] = await Promise.all([
    listUsersReachableFromCurrentGroup({
      executor,
      groupId: groups.adminGroupId,
    }),
    listUsersReachableFromCurrentGroup({
      executor,
      groupId: groups.memberGroupId,
    }),
  ]);
  for (const userId of [...admins, ...members]) {
    if (peerUserIdSet.has(userId)) {
      authorizedUserIds.add(userId);
    }
  }
}

/**
 * Resolves the subset of organizations and users referenced on a transparency
 * monitor page that `callerUserId` is authorized to inspect.
 *
 * Uses the signed principal access plane (`requireDirectOrganizationAccess`,
 * which verifies organization directory heads, signed admin/member group
 * policies, and per-organization two-factor standing). Unauthorized,
 * two-factor-gated, or inconsistent organizations stay redacted rather than
 * failing the monitor page; unexpected database errors propagate.
 */
export async function resolveTransparencyMonitorScope(input: {
  readonly callerUserId: string;
  readonly executor: DatabaseSession;
  readonly pageOrganizationIds: ReadonlySet<string>;
  readonly pageUserIds: ReadonlySet<string>;
}): Promise<TransparencyMonitorScope> {
  const authorizedOrganizationIds = new Set<string>();
  const authorizedUserIds = new Set<string>([input.callerUserId]);
  const peerUserIds = [...input.pageUserIds].filter(
    (userId) => userId !== input.callerUserId,
  );
  if (input.pageOrganizationIds.size === 0 && peerUserIds.length === 0) {
    return { authorizedOrganizationIds, authorizedUserIds };
  }

  const candidateByOrgId = await loadCandidateOrganizationsForCaller(
    input.executor,
    input.callerUserId,
  );
  if (candidateByOrgId.size === 0) {
    return { authorizedOrganizationIds, authorizedUserIds };
  }

  const peerCandidateOrgIds = await findPeerCandidateOrganizationIds(
    input.executor,
    candidateByOrgId,
    peerUserIds,
  );
  const orgIdsToVerify = new Set<string>(peerCandidateOrgIds);
  for (const orgId of input.pageOrganizationIds) {
    if (candidateByOrgId.has(orgId)) {
      orgIdsToVerify.add(orgId);
    }
  }

  const peerUserIdSet = new Set(peerUserIds);
  for (const organizationId of orgIdsToVerify) {
    const access = await tryVerifyOrganizationAccess(
      input.executor,
      organizationId,
      input.callerUserId,
    );
    if (!access) {
      continue;
    }
    authorizedOrganizationIds.add(organizationId);
    if (peerCandidateOrgIds.has(organizationId)) {
      await collectVerifiedPeers(
        input.executor,
        access.organization,
        peerUserIdSet,
        authorizedUserIds,
      );
    }
  }

  return { authorizedOrganizationIds, authorizedUserIds };
}
