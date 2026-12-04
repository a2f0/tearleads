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
import type { GroupEnvelopeSnapshot } from "./sharedGroupEpochRotationState";

const MAX_MEMBER_CHAIN_CONCURRENCY = 4;

export interface OrganizationEnvelopeScan {
  readonly adminGroupId: string;
  readonly groups: readonly GroupEnvelopeSnapshot[];
  readonly memberGroupId: string;
}

export interface SharedRotationHooks {
  readonly now?: (() => number) | undefined;
  readonly readGroups?:
    | ((
        groupIds?: readonly string[],
      ) => Promise<OrganizationEnvelopeScan | null>)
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

/**
 * Read-only scan of an organization's active groups using the verified
 * directory and Admins policy, without acquiring a mutation lease or calling
 * `recoverPendingPrincipalMutation`.
 */
export async function readOrganizationGroupEnvelopesReadOnly(input: {
  readonly groupIds?: readonly string[] | undefined;
  readonly organizationId: string;
  readonly runtime: InternalWorkflowRuntimeInput;
  readonly signerUserId: string;
  readonly stillCurrent: () => boolean;
}): Promise<OrganizationEnvelopeScan | null> {
  const resolveCurrentPolicy =
    input.runtime.principalPolicies.createCurrentPolicyResolver();
  if (!resolveCurrentPolicy) return null;
  const authority = await loadCurrentOrganizationAuthority({
    execSql: input.runtime.infra.execSql,
    organizationId: input.organizationId,
    resolveCurrentPolicy,
    stillCurrent: input.stillCurrent,
  });
  if (
    !organizationAdminSignerUserIds(authority.admins.policy).includes(
      input.signerUserId,
    )
  ) {
    return null;
  }
  const allIds = authority.descriptor.groupHeads.map(
    (head) => head.principalId,
  );
  const targetIds = input.groupIds
    ? input.groupIds.filter((id) => allIds.includes(id))
    : allIds;
  const groups: GroupEnvelopeSnapshot[] = [];
  for (const groupId of targetIds) {
    if (!authority.stillCurrent()) break;
    const resolved =
      groupId === authority.descriptor.adminGroupId
        ? authority.admins
        : await authority.readGroup(groupId);
    groups.push({
      envelopes: resolved.current.currentMemberEnvelopes.envelopes,
      groupId,
    });
  }
  return {
    adminGroupId: authority.descriptor.adminGroupId,
    groups,
    memberGroupId: authority.descriptor.memberGroupId,
  };
}

export function prepareSharedRotationContext(input: {
  readonly hooks?: SharedRotationHooks | undefined;
  readonly organizationId: string;
  readonly runtime: InternalRuntime;
  readonly stillCurrent: () => boolean;
}) {
  const baseSnapshot = input.runtime.workflowInput();
  const signerUserId = baseSnapshot.auth.userId;
  const signingContext = resolveRotationSigningContext(baseSnapshot.crypto);
  if (
    !input.organizationId ||
    !baseSnapshot.auth.isAuthenticated ||
    !baseSnapshot.state.online ||
    !signerUserId ||
    !baseSnapshot.auth.defaultOrganizationId ||
    input.organizationId === baseSnapshot.auth.defaultOrganizationId ||
    !signingContext ||
    !input.runtime.identityTrustDomain ||
    baseSnapshot.infra.dbStatus !== "ready" ||
    (!input.hooks?.resolveMemberEpochs &&
      !baseSnapshot.resolveTrustedUserIdentity?.userDeviceChain) ||
    !input.stillCurrent()
  ) {
    return null;
  }
  const runtime: InternalWorkflowRuntimeInput =
    baseSnapshot.auth.organizationId === input.organizationId
      ? baseSnapshot
      : {
          ...baseSnapshot,
          auth: { ...baseSnapshot.auth, organizationId: input.organizationId },
        };
  const readGroups =
    input.hooks?.readGroups ??
    ((groupIds?: readonly string[]) =>
      readOrganizationGroupEnvelopesReadOnly({
        groupIds,
        organizationId: input.organizationId,
        runtime,
        signerUserId,
        stillCurrent: input.stillCurrent,
      }));
  const rotateGroup =
    input.hooks?.rotateGroup ??
    (() => {
      const mutateCurrent = createCurrentPrincipalMutation({
        organizationId: input.organizationId,
        runtime,
        signerUserId,
        ...signingContext,
        stillCurrent: input.stillCurrent,
      });
      return mutateCurrent
        ? async (groupId: string) =>
            (await mutateCurrent(groupId, { kind: "rotate" })).response
        : null;
    })();
  if (!rotateGroup) return null;
  const resolveMemberEpochs =
    input.hooks?.resolveMemberEpochs ??
    ((userIds: readonly string[]) =>
      resolveMemberCurrentKeyEpochs({
        logError: runtime.util.logError,
        organizationId: input.organizationId,
        reportSecurityIncident: runtime.util.reportSecurityIncident,
        resolveTrustedUserIdentity: runtime.resolveTrustedUserIdentity,
        stillCurrent: input.stillCurrent,
        userIds,
      }));
  return { readGroups, resolveMemberEpochs, rotateGroup, runtime };
}
