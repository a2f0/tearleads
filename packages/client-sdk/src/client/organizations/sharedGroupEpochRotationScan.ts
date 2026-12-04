import { KeyingVerificationError } from "@tearleads/crypto";
import type { OrganizationReadModelDeltaResponse } from "@tearleads/validators/response";
import { organizationAdminSignerUserIds } from "../../data/principalContracts/principalPolicyAdminSigners";
import { runWithSecurityIncidentReporting } from "../../data/shared/securityIncidents";
import {
  resolveCurrentUserEncryptionTarget,
  type TrustedUserIdentityResolver,
} from "../../data/trustedUserIdentity";
import { loadCurrentOrganizationAuthority } from "../../workflows/organizations/currentOrganizationAuthority";
import type {
  InternalRuntime,
  InternalWorkflowRuntimeInput,
} from "../runtime/workflowRuntime";
import { createCurrentPrincipalMutation } from "./currentPrincipalMutations";
import { resolveRotationSigningContext } from "./deviceRemovalRotation";
import {
  type GroupEnvelopeSnapshot,
  groupHasStaleMemberEnvelope,
  orderStaleGroupIds,
} from "./sharedGroupEpochRotationState";

const MAX_MEMBER_CHAIN_CONCURRENCY = 4;

export interface OrganizationEnvelopeScan {
  readonly adminGroupId: string;
  readonly groups: readonly GroupEnvelopeSnapshot[];
  readonly memberGroupId: string;
  readonly status: "ok";
  readonly unreadableGroupIds: readonly string[];
}

export type OrganizationEnvelopeScanResult =
  | OrganizationEnvelopeScan
  | { readonly status: "not_admin" }
  | { readonly status: "superseded" }
  | { readonly status: "unavailable" };

export interface SharedRotationHooks {
  readonly now?: (() => number) | undefined;
  readonly readGroups?:
    | ((
        groupIds?: readonly string[],
      ) => Promise<OrganizationEnvelopeScanResult>)
    | undefined;
  readonly resolveMemberEpochs?:
    | ((userIds: readonly string[]) => Promise<Map<string, number>>)
    | undefined;
  readonly rotateGroup?:
    | ((groupId: string) => Promise<{
        readonly readModel?: OrganizationReadModelDeltaResponse | undefined;
      }>)
    | undefined;
}

export type SharedRotationPrerequisiteFailure =
  | "missing_organization_id"
  | "unauthenticated"
  | "offline"
  | "missing_user_id"
  | "missing_default_organization"
  | "personal_organization"
  | "missing_signing_context"
  | "missing_trust_domain"
  | "database_not_ready"
  | "missing_device_chain_resolver"
  | "not_current"
  | "mutation_runtime_unavailable";

async function resolveSingleMemberEpoch(input: {
  readonly logError: (message: string | Error, cause?: unknown) => void;
  readonly organizationId: string;
  readonly reportSecurityIncident: InternalWorkflowRuntimeInput["util"]["reportSecurityIncident"];
  readonly resolveTrustedUserIdentity: TrustedUserIdentityResolver;
  readonly stillCurrent: () => boolean;
  readonly userId: string;
}): Promise<number | null> {
  try {
    const identity = await input.resolveTrustedUserIdentity(input.userId);
    if (!identity || !input.stillCurrent()) return null;
    const target = await runWithSecurityIncidentReporting(
      input.reportSecurityIncident,
      {
        objectId: input.userId,
        objectKind: "user",
        operation: "organization.shared_group_epoch_rotation.member_chain",
        organizationId: input.organizationId,
      },
      () =>
        resolveCurrentUserEncryptionTarget({
          identity,
          refresh: true,
          userDeviceChain: input.resolveTrustedUserIdentity.userDeviceChain,
        }),
    );
    return target.userKeyEpoch;
  } catch (error) {
    if (error instanceof KeyingVerificationError) {
      // Incident already reported by runWithSecurityIncidentReporting; skip
      // only this member so unrelated groups in the org can still rotate.
      return null;
    }
    input.logError(
      `Failed to inspect user key epoch for shared-group rotation (${input.userId})`,
      error,
    );
    return null;
  }
}

export async function resolveMemberCurrentKeyEpochs(input: {
  readonly logError: (message: string | Error, cause?: unknown) => void;
  readonly organizationId: string;
  readonly reportSecurityIncident: InternalWorkflowRuntimeInput["util"]["reportSecurityIncident"];
  readonly resolveTrustedUserIdentity: TrustedUserIdentityResolver;
  readonly stillCurrent: () => boolean;
  readonly userIds: readonly string[];
}): Promise<Map<string, number>> {
  const epochs = new Map<string, number>();
  if (
    !input.resolveTrustedUserIdentity.userDeviceChain ||
    input.userIds.length === 0
  ) {
    return epochs;
  }
  let cursor = 0;
  const runWorker = async () => {
    while (cursor < input.userIds.length && input.stillCurrent()) {
      const userId = input.userIds[cursor];
      cursor += 1;
      if (!userId) continue;
      const epoch = await resolveSingleMemberEpoch({ ...input, userId });
      if (epoch !== null) epochs.set(userId, epoch);
    }
  };
  const workers = Math.min(MAX_MEMBER_CHAIN_CONCURRENCY, input.userIds.length);
  await Promise.all(Array.from({ length: workers }, () => runWorker()));
  return epochs;
}

async function readSingleGroupSnapshot(input: {
  readonly authority: Awaited<
    ReturnType<typeof loadCurrentOrganizationAuthority>
  >;
  readonly groupId: string;
  readonly organizationId: string;
  readonly runtime: InternalWorkflowRuntimeInput;
}): Promise<GroupEnvelopeSnapshot | null> {
  if (input.groupId === input.authority.descriptor.adminGroupId) {
    return {
      envelopes:
        input.authority.admins.current.currentMemberEnvelopes.envelopes,
      groupId: input.groupId,
    };
  }
  try {
    const resolved = await input.authority.readGroup(input.groupId);
    return {
      envelopes: resolved.current.currentMemberEnvelopes.envelopes,
      groupId: input.groupId,
    };
  } catch (error) {
    if (error instanceof KeyingVerificationError) {
      await runWithSecurityIncidentReporting(
        input.runtime.util.reportSecurityIncident,
        {
          objectId: input.groupId,
          objectKind: "principal",
          operation: "organization.shared_group_epoch_rotation.read_group",
          organizationId: input.organizationId,
        },
        async () => {
          throw error;
        },
      ).catch(() => undefined);
    } else {
      input.runtime.util.logError(
        `Failed to inspect group ${input.groupId} during shared-group epoch scan`,
        error,
      );
    }
    return null;
  }
}

async function resolveReadOnlyAuthority(input: {
  readonly loadAuthority?:
    | (() => Promise<
        Awaited<ReturnType<typeof loadCurrentOrganizationAuthority>>
      >)
    | undefined;
  readonly organizationId: string;
  readonly runtime: InternalWorkflowRuntimeInput;
  readonly stillCurrent: () => boolean;
}) {
  if (input.loadAuthority) return input.loadAuthority();
  const resolveCurrentPolicy =
    input.runtime.principalPolicies.createCurrentPolicyResolver();
  if (!resolveCurrentPolicy) return null;
  return loadCurrentOrganizationAuthority({
    execSql: input.runtime.infra.execSql,
    organizationId: input.organizationId,
    resolveCurrentPolicy,
    stillCurrent: input.stillCurrent,
  });
}

/**
 * Read-only scan of an organization's active groups using the verified
 * directory and Admins policy, without acquiring a mutation lease or calling
 * `recoverPendingPrincipalMutation`.
 */
export async function readOrganizationGroupEnvelopesReadOnly(input: {
  readonly groupIds?: readonly string[] | undefined;
  readonly loadAuthority?:
    | (() => Promise<
        Awaited<ReturnType<typeof loadCurrentOrganizationAuthority>>
      >)
    | undefined;
  readonly organizationId: string;
  readonly runtime: InternalWorkflowRuntimeInput;
  readonly signerUserId: string;
  readonly stillCurrent: () => boolean;
}): Promise<OrganizationEnvelopeScanResult> {
  const authority = await resolveReadOnlyAuthority(input);
  if (!authority) {
    return input.stillCurrent()
      ? { status: "unavailable" }
      : { status: "superseded" };
  }
  if (
    !organizationAdminSignerUserIds(authority.admins.policy).includes(
      input.signerUserId,
    )
  ) {
    return { status: "not_admin" };
  }
  const allIds = authority.descriptor.groupHeads.map(
    (head) => head.principalId,
  );
  const targetIds = input.groupIds
    ? input.groupIds.filter((id) => allIds.includes(id))
    : allIds;
  const groups: GroupEnvelopeSnapshot[] = [];
  const unreadableGroupIds: string[] = [];
  for (const groupId of targetIds) {
    if (!authority.stillCurrent()) return { status: "superseded" };
    const snapshot = await readSingleGroupSnapshot({
      authority,
      groupId,
      organizationId: input.organizationId,
      runtime: input.runtime,
    });
    if (snapshot) {
      groups.push(snapshot);
    } else {
      unreadableGroupIds.push(groupId);
    }
  }
  if (!authority.stillCurrent()) return { status: "superseded" };
  return {
    adminGroupId: authority.descriptor.adminGroupId,
    groups,
    memberGroupId: authority.descriptor.memberGroupId,
    status: "ok",
    unreadableGroupIds,
  };
}

function checkSharedRotationPrerequisites(input: {
  readonly baseSnapshot: InternalWorkflowRuntimeInput;
  readonly hooks?: SharedRotationHooks | undefined;
  readonly identityTrustDomain: string | null;
  readonly organizationId: string;
  readonly stillCurrent: () => boolean;
}): SharedRotationPrerequisiteFailure | null {
  const { baseSnapshot } = input;
  if (!input.organizationId) return "missing_organization_id";
  if (!baseSnapshot.auth.isAuthenticated) return "unauthenticated";
  if (!baseSnapshot.state.online) return "offline";
  if (!baseSnapshot.auth.userId) return "missing_user_id";
  if (!baseSnapshot.auth.defaultOrganizationId) {
    return "missing_default_organization";
  }
  if (input.organizationId === baseSnapshot.auth.defaultOrganizationId) {
    return "personal_organization";
  }
  if (!resolveRotationSigningContext(baseSnapshot.crypto)) {
    return "missing_signing_context";
  }
  if (!input.identityTrustDomain) return "missing_trust_domain";
  if (baseSnapshot.infra.dbStatus !== "ready") return "database_not_ready";
  if (
    !input.hooks?.resolveMemberEpochs &&
    !baseSnapshot.resolveTrustedUserIdentity?.userDeviceChain
  ) {
    return "missing_device_chain_resolver";
  }
  if (!input.stillCurrent()) return "not_current";
  return null;
}

function createDefaultRotateGroup(input: {
  readonly organizationId: string;
  readonly runtime: InternalWorkflowRuntimeInput;
  readonly signerUserId: string;
  readonly signingContext: NonNullable<
    ReturnType<typeof resolveRotationSigningContext>
  >;
  readonly stillCurrent: () => boolean;
}) {
  const mutateCurrent = createCurrentPrincipalMutation({
    organizationId: input.organizationId,
    runtime: input.runtime,
    signerUserId: input.signerUserId,
    ...input.signingContext,
    stillCurrent: input.stillCurrent,
  });
  return mutateCurrent
    ? async (groupId: string) =>
        (await mutateCurrent(groupId, { kind: "rotate" })).response
    : null;
}

export function prepareSharedRotationContext(input: {
  readonly hooks?: SharedRotationHooks | undefined;
  readonly organizationId: string;
  readonly runtime: InternalRuntime;
  readonly stillCurrent: () => boolean;
}) {
  const baseSnapshot = input.runtime.workflowInput();
  const failure = checkSharedRotationPrerequisites({
    baseSnapshot,
    hooks: input.hooks,
    identityTrustDomain: input.runtime.identityTrustDomain,
    organizationId: input.organizationId,
    stillCurrent: input.stillCurrent,
  });
  const signerUserId = baseSnapshot.auth.userId;
  const signingContext = resolveRotationSigningContext(baseSnapshot.crypto);
  if (failure || !signerUserId || !signingContext) {
    return {
      failure: failure ?? "missing_signing_context",
      ok: false as const,
    };
  }
  const runtime: InternalWorkflowRuntimeInput =
    baseSnapshot.auth.organizationId === input.organizationId
      ? baseSnapshot
      : {
          ...baseSnapshot,
          auth: { ...baseSnapshot.auth, organizationId: input.organizationId },
        };
  const rotateGroup =
    input.hooks?.rotateGroup ??
    createDefaultRotateGroup({
      organizationId: input.organizationId,
      runtime,
      signerUserId,
      signingContext,
      stillCurrent: input.stillCurrent,
    });
  if (!rotateGroup) {
    return {
      failure: "mutation_runtime_unavailable" as const,
      ok: false as const,
    };
  }
  return {
    ok: true as const,
    readGroups:
      input.hooks?.readGroups ??
      ((groupIds?: readonly string[]) =>
        readOrganizationGroupEnvelopesReadOnly({
          groupIds,
          organizationId: input.organizationId,
          runtime,
          signerUserId,
          stillCurrent: input.stillCurrent,
        })),
    resolveMemberEpochs:
      input.hooks?.resolveMemberEpochs ??
      ((userIds: readonly string[]) =>
        resolveMemberCurrentKeyEpochs({
          logError: runtime.util.logError,
          organizationId: input.organizationId,
          reportSecurityIncident: runtime.util.reportSecurityIncident,
          resolveTrustedUserIdentity: runtime.resolveTrustedUserIdentity,
          stillCurrent: input.stillCurrent,
          userIds,
        })),
    rotateGroup,
    runtime,
  };
}

export function selectStaleGroupsForScan(
  scan: OrganizationEnvelopeScan,
  memberEpochs: ReadonlyMap<string, number>,
): string[] {
  return orderStaleGroupIds(
    scan.groups
      .filter((group) => groupHasStaleMemberEnvelope(group, memberEpochs))
      .map((group) => group.groupId),
    scan.adminGroupId,
    scan.memberGroupId,
  );
}
