import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import {
  organizations,
  principalMembershipProjection,
  users,
} from "@tearleads/api-shared/schema";
import { MAX_TRANSPARENCY_ENTRIES_LIMIT } from "@tearleads/validators/response";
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

export class TransparencyMonitorPolicyIntegrityError extends Error {
  constructor(
    readonly organizationId: string,
    message: string,
  ) {
    super(`Organization ${organizationId}: ${message}`);
    this.name = "TransparencyMonitorPolicyIntegrityError";
  }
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

async function findPeerCandidatePeersByOrg(
  executor: DatabaseSession,
  candidateByOrgId: ReadonlyMap<string, CandidateOrganizationGroups>,
  peerUserIds: readonly string[],
): Promise<Map<string, Set<string>>> {
  const peersByOrgId = new Map<string, Set<string>>();
  if (peerUserIds.length === 0) {
    return peersByOrgId;
  }
  const groupToOrgId = new Map<string, string>();
  for (const [orgId, groups] of candidateByOrgId) {
    groupToOrgId.set(groups.adminGroupId, orgId);
    groupToOrgId.set(groups.memberGroupId, orgId);
  }
  const member = principalMembershipProjection;
  const rows = await executor
    .select({ principalId: member.principalId, userId: member.userId })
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
    if (orgId === undefined) {
      continue;
    }
    const peerSet = peersByOrgId.get(orgId) ?? new Set<string>();
    peerSet.add(row.userId);
    peersByOrgId.set(orgId, peerSet);
  }
  return peersByOrgId;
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
    if (error instanceof OrganizationManagerError) {
      if (error.status === 403 || error.status === 404) {
        return { status: "denied" };
      }
      if (error.status === 409) {
        throw new TransparencyMonitorPolicyIntegrityError(
          organizationId,
          error.message,
        );
      }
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

function selectActiveTwoFactorWithheldOrgIds(input: {
  readonly authorizedUserIds: ReadonlySet<string>;
  readonly pageOrganizationIds: ReadonlySet<string>;
  readonly peerCandidatesByOrgId: ReadonlyMap<string, ReadonlySet<string>>;
  readonly twoFactorCandidateOrgIds: readonly string[];
}): string[] {
  const active: string[] = [];
  for (const orgId of input.twoFactorCandidateOrgIds) {
    if (input.pageOrganizationIds.has(orgId)) {
      active.push(orgId);
      continue;
    }
    const candidatePeers = input.peerCandidatesByOrgId.get(orgId);
    if (
      candidatePeers &&
      [...candidatePeers].some(
        (peerUserId) => !input.authorizedUserIds.has(peerUserId),
      )
    ) {
      active.push(orgId);
    }
  }
  active.sort();
  return active.slice(0, MAX_TRANSPARENCY_ENTRIES_LIMIT);
}

/**
 * Resolves the subset of organizations and users referenced on a transparency
 * monitor page that `callerUserId` is authorized to inspect.
 *
 * Callers run this inside one read-only repeatable-read transaction so
 * candidate discovery, signed principal policy verification, and co-member
 * reachability share one snapshot. Non-membership (403/404) stays redacted,
 * two-factor step-up refusals that actually withheld an entry on the page are
 * reported in `twoFactorWithheldOrganizationIds` (capped at the page limit),
 * and 409 policy-integrity failures propagate with the damaged organization id.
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
    return {
      authorizedOrganizationIds,
      authorizedUserIds,
      twoFactorWithheldOrganizationIds: [],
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
      twoFactorWithheldOrganizationIds: [],
    };
  }

  const peerCandidatesByOrgId = await findPeerCandidatePeersByOrg(
    input.executor,
    candidateByOrgId,
    peerUserIds,
  );
  const orgIdsToVerify = new Set<string>(peerCandidatesByOrgId.keys());
  for (const orgId of input.pageOrganizationIds) {
    if (candidateByOrgId.has(orgId)) {
      orgIdsToVerify.add(orgId);
    }
  }

  const twoFactorCandidateOrgIds: string[] = [];
  const peerUserIdSet = new Set(peerUserIds);
  for (const organizationId of orgIdsToVerify) {
    const outcome = await verifyOrganizationAccessForMonitor(
      input.executor,
      organizationId,
      input.callerUserId,
    );
    if (outcome.status === "two_factor_withheld") {
      twoFactorCandidateOrgIds.push(organizationId);
      continue;
    }
    if (outcome.status !== "authorized") {
      continue;
    }
    authorizedOrganizationIds.add(organizationId);
    if (peerCandidatesByOrgId.has(organizationId)) {
      await collectVerifiedPeers(
        input.executor,
        outcome.access.organization,
        peerUserIdSet,
        authorizedUserIds,
      );
    }
  }

  return {
    authorizedOrganizationIds,
    authorizedUserIds,
    twoFactorWithheldOrganizationIds: selectActiveTwoFactorWithheldOrgIds({
      authorizedUserIds,
      pageOrganizationIds: input.pageOrganizationIds,
      peerCandidatesByOrgId,
      twoFactorCandidateOrgIds,
    }),
  };
}
