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
  readonly twoFactorWithheldOrganizationIds: readonly string[];
}

interface CandidateOrganizationGroups {
  readonly adminGroupId: string;
  readonly memberGroupId: string;
}

type VerifiedOrganizationOutcome =
  | {
      readonly access: Awaited<
        ReturnType<typeof requireDirectOrganizationAccess>
      >;
      readonly status: "authorized";
    }
  | { readonly status: "denied" }
  | { readonly status: "two_factor_withheld" };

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

async function verifyOrganizationAccessForMonitor(
  executor: DatabaseSession,
  organizationId: string,
  callerUserId: string,
): Promise<VerifiedOrganizationOutcome> {
  try {
    const access = await requireDirectOrganizationAccess({
      executor,
      organizationId,
      userId: callerUserId,
    });
    return { access, status: "authorized" };
  } catch (error) {
    if (error instanceof OrganizationTwoFactorRequiredError) {
      return { status: "two_factor_withheld" };
    }
    if (
      error instanceof OrganizationManagerError &&
      (error.status === 403 || error.status === 404)
    ) {
      return { status: "denied" };
    }
    // Propagate 409 signed-policy integrity failures and unexpected DB errors
    // so damaged organizations are never silently hidden as redacted entries.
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
 * Callers run this inside one read-only repeatable-read transaction so
 * candidate discovery, signed principal policy verification, and co-member
 * reachability share one snapshot. Non-membership (403/404) stays redacted,
 * two-factor step-up refusals are reported in
 * `twoFactorWithheldOrganizationIds`, and 409 policy-integrity failures
 * propagate so damaged organizations are never silently skipped.
 */
export async function resolveTransparencyMonitorScope(input: {
  readonly callerUserId: string;
  readonly executor: DatabaseSession;
  readonly pageOrganizationIds: ReadonlySet<string>;
  readonly pageUserIds: ReadonlySet<string>;
}): Promise<TransparencyMonitorScope> {
  const authorizedOrganizationIds = new Set<string>();
  const authorizedUserIds = new Set<string>([input.callerUserId]);
  const twoFactorWithheldOrganizationIds: string[] = [];
  const peerUserIds = [...input.pageUserIds].filter(
    (userId) => userId !== input.callerUserId,
  );
  if (input.pageOrganizationIds.size === 0 && peerUserIds.length === 0) {
    return {
      authorizedOrganizationIds,
      authorizedUserIds,
      twoFactorWithheldOrganizationIds,
    };
  }

  const candidateByOrgId = await loadCandidateOrganizationsForCaller(
    input.executor,
    input.callerUserId,
  );
  if (candidateByOrgId.size === 0) {
    return {
      authorizedOrganizationIds,
      authorizedUserIds,
      twoFactorWithheldOrganizationIds,
    };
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
    const outcome = await verifyOrganizationAccessForMonitor(
      input.executor,
      organizationId,
      input.callerUserId,
    );
    if (outcome.status === "two_factor_withheld") {
      twoFactorWithheldOrganizationIds.push(organizationId);
      continue;
    }
    if (outcome.status !== "authorized") {
      continue;
    }
    authorizedOrganizationIds.add(organizationId);
    if (peerCandidateOrgIds.has(organizationId)) {
      await collectVerifiedPeers(
        input.executor,
        outcome.access.organization,
        peerUserIdSet,
        authorizedUserIds,
      );
    }
  }

  twoFactorWithheldOrganizationIds.sort();
  return {
    authorizedOrganizationIds,
    authorizedUserIds,
    twoFactorWithheldOrganizationIds,
  };
}
