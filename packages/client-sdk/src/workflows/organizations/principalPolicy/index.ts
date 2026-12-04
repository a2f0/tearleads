export { createOrganizationGroup } from "../groups/groupCreation";

import type {
  PrincipalPolicyExternalAuthority,
  ReferencedPrincipalHead,
  SigningKeyPair,
  VerifiedPrincipalPolicy,
} from "@tearleads/crypto";
import type {
  ContainerMutationRequest,
  PutPrincipalPolicyRequest,
} from "@tearleads/validators/request";
import type {
  ContainerMutationResponse,
  PrincipalPolicyBundleResponse,
} from "@tearleads/validators/response";
import {
  buildOrganizationGroupDirectoryPolicyRequest,
  replaceOrganizationGroupHead,
} from "../../../data/principals/organizationGroupDirectoryRequest";
import type { GroupPolicyNameReader } from "../../../data/principals/principalPolicyRequest";
import {
  buildInitialGroupPolicyRequest,
  buildInitialMemberGroupPolicyRequest,
} from "../../../data/principals/principalPolicyRequest";
import type { SecurityIncidentReporter } from "../../../data/shared/securityIncidents";
import type { UnwrapSecretKey } from "../../../data/shared/unwrapSecretKeys";
import type { ExecSql } from "../../../data/sqlite/sqlSchema";
import type { TrustedUserIdentityResolver } from "../../../data/trustedUserIdentity";
import { assertGroupMembershipName } from "../groupNames/groupMembershipName";
import { prepareAuthoredGroupPolicy } from "../groupPolicy/groupPolicyMutationAcknowledgement";
import {
  type AcknowledgedGroupPolicyBundle,
  cacheGroupPolicy,
  commitGroupPolicyMutation,
  loadGroupPolicyMutationContext,
  type PrincipalPolicyReadWriteApi,
} from "../groupPolicy/groupPolicyMutationContext";
import { groupPolicyMutationHead } from "../groupPolicy/groupPolicyMutationHead";
import {
  buildAddGroupUserPolicyRequest,
  buildGroupAccessSetShrinkPolicyRequest,
  buildRemoveGroupUserPolicyRequest,
  buildSetGroupContainerGrantPolicyRequest,
} from "../groupPolicy/groupPolicyRequests";
import {
  createUserEncryptionTargetsRefresher,
  projectionUserIds,
  resolveRequiredUserEncryptionTargets,
  resolveRequiredUserIdentities,
} from "../trustedOrganizationUsers";

export { buildInitialGroupPolicyRequest, buildInitialMemberGroupPolicyRequest };

interface PreparedGroupContainerMutations {
  readonly retiredContainerIds: readonly string[];
  readonly acknowledge: (
    responses: readonly ContainerMutationResponse[],
    stillCurrent?: (() => boolean) | undefined,
  ) => Promise<void>;
  /** Sign the descendant rekeys a refused commit named; see `carry` there. */
  readonly carry?:
    | ((
        requiredContainerIds: readonly string[],
      ) => Promise<readonly ContainerMutationRequest[]>)
    | undefined;
  readonly requests: readonly ContainerMutationRequest[];
}

type PrepareGroupContainerMutations = (input: {
  readonly currentPolicy: PrincipalPolicyBundleResponse;
  readonly nextPolicy: VerifiedPrincipalPolicy;
}) => Promise<
  readonly ContainerMutationRequest[] | PreparedGroupContainerMutations
>;

interface CommitAndCacheGroupPolicyMutationInput {
  readonly afterPolicyCommitBeforeCache?: (() => Promise<void>) | undefined;
  readonly apiClient: PrincipalPolicyReadWriteApi;
  readonly assertCanCommit?: (() => void) | undefined;
  readonly beforePolicyCommit?:
    | ((head: ReferencedPrincipalHead) => void)
    | undefined;
  readonly currentPolicy: PrincipalPolicyBundleResponse;
  /** The signer's KEM secret; it keeps the directory key when admins grow. */
  readonly currentUserSecretKey: UnwrapSecretKey | null;
  readonly execSql: ExecSql;
  readonly externalAuthority: PrincipalPolicyExternalAuthority | undefined;
  readonly groupId: string;
  readonly organizationId: string;
  readonly policyContext: Awaited<
    ReturnType<typeof loadGroupPolicyMutationContext>
  >;
  readonly prepareContainerMutations?:
    | PrepareGroupContainerMutations
    | undefined;
  readonly request: PutPrincipalPolicyRequest;
  readonly resolveTrustedUserIdentity: TrustedUserIdentityResolver;
}

function createPolicyMutationCommitGuard(
  assertCanCommit: (() => void) | undefined,
): (() => boolean) | undefined {
  if (!assertCanCommit) return undefined;
  return () => {
    assertCanCommit();
    return true;
  };
}

/** Plan the container mutations for a policy change and attach them to the request. */
async function prepareGroupContainerMutations(
  input: CommitAndCacheGroupPolicyMutationInput,
  expectedHead: ReferencedPrincipalHead,
): Promise<Partial<PreparedGroupContainerMutations> | null> {
  if (!input.prepareContainerMutations) return null;
  const prepared = await input.prepareContainerMutations({
    currentPolicy: input.currentPolicy,
    nextPolicy: await prepareAuthoredGroupPolicy({
      currentPolicy: input.currentPolicy,
      expectedHead,
      request: input.request,
    }),
  });
  if ("requests" in prepared) {
    input.request.containerMutations = [...prepared.requests];
    return prepared;
  }
  input.request.containerMutations = [...prepared];
  return {};
}

async function commitAndCacheGroupPolicyMutation(
  input: CommitAndCacheGroupPolicyMutationInput,
): Promise<AcknowledgedGroupPolicyBundle> {
  const stillCurrent = createPolicyMutationCommitGuard(input.assertCanCommit);
  const expectedHead = await groupPolicyMutationHead(input.request);
  input.beforePolicyCommit?.(expectedHead);
  const containerMutations = await prepareGroupContainerMutations(
    input,
    expectedHead,
  );
  const nextAdminProjection = input.policyContext.isOrganizationAdminsGroup
    ? input.request.projection
    : input.policyContext.adminPolicyBundle.currentProjection;
  const adminUsers = await resolveRequiredUserIdentities({
    resolveTrustedUserIdentity: input.resolveTrustedUserIdentity,
    userIds: projectionUserIds(nextAdminProjection),
  });
  const adminUserEncryptionKeys = await resolveRequiredUserEncryptionTargets({
    identities: adminUsers,
    resolveTrustedUserIdentity: input.resolveTrustedUserIdentity,
  });
  const organizationRequest =
    await buildOrganizationGroupDirectoryPolicyRequest({
      adminProjection: nextAdminProjection,
      adminUserEncryptionKeys,
      adminUsers,
      currentPolicy: input.policyContext.organizationPolicyBundle,
      currentUserSecretKey: input.currentUserSecretKey,
      descriptor: input.policyContext.organizationDescriptor,
      groupHeads: replaceOrganizationGroupHead({
        descriptor: input.policyContext.organizationDescriptor,
        nextHead: expectedHead,
      }),
      refreshAdminUserEncryptionKeys: createUserEncryptionTargetsRefresher(
        adminUsers,
        input.resolveTrustedUserIdentity,
      ),
      signerUserId: input.policyContext.signerUserId,
      signingFingerprint: input.policyContext.signingFingerprint,
      signingKeyPair: input.policyContext.signingKeyPair,
    });
  input.assertCanCommit?.();
  const acknowledgedBundle = await commitGroupPolicyMutation({
    apiClient: input.apiClient,
    carryDescendantRekeys: containerMutations?.carry,
    retiredContainerIds: () => containerMutations?.retiredContainerIds ?? [],
    currentPolicy: input.currentPolicy,
    execSql: input.execSql,
    expectedHead,
    groupId: input.groupId,
    organizationId: input.organizationId,
    organizationPolicy: input.policyContext.organizationPolicyBundle,
    organizationRequest,
    request: input.request,
    stillCurrent,
  });
  input.assertCanCommit?.();
  if (containerMutations?.acknowledge) {
    await containerMutations.acknowledge(
      acknowledgedBundle.containerMutations,
      stillCurrent,
    );
  }
  input.assertCanCommit?.();
  await input.afterPolicyCommitBeforeCache?.();
  input.assertCanCommit?.();
  await cacheGroupPolicy({
    acknowledgedMemberEnvelopes: acknowledgedBundle.currentMemberEnvelopes,
    apiClient: input.apiClient,
    execSql: input.execSql,
    expectedCurrentHead: expectedHead,
    externalAuthority: input.externalAuthority,
    groupId: input.groupId,
    localPolicyCheckpoint: {
      principalId: expectedHead.principalId,
      principalType: expectedHead.principalType,
      stateHash: expectedHead.stateHash,
      version: expectedHead.version,
    },
    organizationId: input.organizationId,
    resolveTrustedUserIdentity: input.resolveTrustedUserIdentity,
    stillCurrent,
  });
  input.assertCanCommit?.();
  return acknowledgedBundle;
}

export async function addOrganizationGroupUser(input: {
  readonly afterPolicyCommitBeforeCache?: (() => Promise<void>) | undefined;
  readonly apiClient: PrincipalPolicyReadWriteApi;
  readonly currentUserSecretKey: UnwrapSecretKey;
  readonly execSql: ExecSql;
  readonly expectedGroupName: string;
  readonly readEncryptedName?: GroupPolicyNameReader;
  readonly groupId: string;
  readonly organizationId: string;
  readonly reportSecurityIncident?: SecurityIncidentReporter | undefined;
  readonly signerUserId: string;
  readonly signingFingerprint: string;
  readonly signingKeyPair: SigningKeyPair;
  readonly targetUserId: string;
  readonly resolveTrustedUserIdentity: TrustedUserIdentityResolver;
  readonly beforePolicyCommit: (
    head: ReferencedPrincipalHead,
    authority: {
      readonly adminGroupId: string;
      readonly memberGroupId: string;
    },
  ) => void;
  readonly prepareContainerMutations?:
    | PrepareGroupContainerMutations
    | undefined;
}): Promise<AcknowledgedGroupPolicyBundle> {
  const policyContext = await loadGroupPolicyMutationContext(input);
  await assertGroupMembershipName(
    policyContext.currentPolicy,
    input.expectedGroupName,
    input.readEncryptedName,
  );
  const identities = await resolveRequiredUserIdentities({
    resolveTrustedUserIdentity: input.resolveTrustedUserIdentity,
    userIds: [
      ...projectionUserIds(policyContext.currentPolicy.currentProjection),
      input.targetUserId,
    ],
  });
  const targetUser = identities.find(
    (identity) => identity.userId === input.targetUserId,
  );
  if (!targetUser) {
    throw new Error(
      `User identity could not be loaded for ${input.targetUserId}`,
    );
  }
  const userEncryptionKeys = await resolveRequiredUserEncryptionTargets({
    identities,
    refreshUserIds: new Set([input.targetUserId]),
    resolveTrustedUserIdentity: input.resolveTrustedUserIdentity,
  });
  const targetUserEncryptionKey = userEncryptionKeys.find(
    (target) => target.userId === input.targetUserId,
  );
  if (!targetUserEncryptionKey) {
    throw new Error(
      `User encryption key could not be loaded for ${input.targetUserId}`,
    );
  }
  const currentUsers = identities.filter(
    (identity) => identity.userId !== input.targetUserId,
  );
  const request = await buildAddGroupUserPolicyRequest({
    ...policyContext,
    currentUserEncryptionKeys: userEncryptionKeys.filter(
      (target) => target.userId !== input.targetUserId,
    ),
    currentUserSecretKey: input.currentUserSecretKey,
    currentUsers,
    refreshCurrentUserEncryptionKeys: createUserEncryptionTargetsRefresher(
      currentUsers,
      input.resolveTrustedUserIdentity,
    ),
    reportSecurityIncident: input.reportSecurityIncident,
    targetUser,
    targetUserEncryptionKey,
  });
  return commitAndCacheGroupPolicyMutation({
    currentUserSecretKey: input.currentUserSecretKey,
    afterPolicyCommitBeforeCache: input.afterPolicyCommitBeforeCache,
    apiClient: input.apiClient,
    beforePolicyCommit: (head) =>
      input.beforePolicyCommit(head, {
        adminGroupId: policyContext.adminGroupId,
        memberGroupId: policyContext.memberGroupId,
      }),
    currentPolicy: policyContext.currentPolicy,
    execSql: input.execSql,
    externalAuthority: policyContext.externalAuthority,
    groupId: input.groupId,
    prepareContainerMutations: input.prepareContainerMutations,
    request,
    organizationId: input.organizationId,
    policyContext,
    resolveTrustedUserIdentity: input.resolveTrustedUserIdentity,
  });
}

/**
 * Removes a user from a group and commits the group's rotated policy with the
 * organization directory successor. With `currentUserSecretKey` the directory
 * keeps its key while the Admins projection is unchanged; without it the
 * directory rotates to a fresh key.
 */
export async function removeOrganizationGroupUser(input: {
  readonly afterPolicyCommitBeforeCache?: (() => Promise<void>) | undefined;
  /** The signer's KEM secret; without it the organization directory rotates. */
  readonly currentUserSecretKey?: UnwrapSecretKey | null | undefined;
  readonly apiClient: PrincipalPolicyReadWriteApi;
  readonly execSql: ExecSql;
  readonly expectedGroupName: string;
  readonly readEncryptedName?: GroupPolicyNameReader;
  readonly groupId: string;
  readonly organizationId: string;
  readonly removedUserId: string;
  readonly resolveTrustedUserIdentity: TrustedUserIdentityResolver;
  readonly signerUserId: string;
  readonly signingFingerprint: string;
  readonly signingKeyPair: SigningKeyPair;
  readonly beforePolicyCommit: (
    head: ReferencedPrincipalHead,
    authority: {
      readonly adminGroupId: string;
      readonly memberGroupId: string;
    },
  ) => void;
  readonly prepareContainerMutations?:
    | PrepareGroupContainerMutations
    | undefined;
}): Promise<AcknowledgedGroupPolicyBundle> {
  const policyContext = await loadGroupPolicyMutationContext(input);
  await assertGroupMembershipName(
    policyContext.currentPolicy,
    input.expectedGroupName,
    input.readEncryptedName,
  );
  const removedKey = input.removedUserId;
  const projection = policyContext.currentPolicy.currentProjection.filter(
    (member) => member.userId !== removedKey,
  );
  if (
    projection.length === policyContext.currentPolicy.currentProjection.length
  ) {
    throw new Error("User is not a group member");
  }
  const remainingUsers = await resolveRequiredUserIdentities({
    resolveTrustedUserIdentity: input.resolveTrustedUserIdentity,
    userIds: projectionUserIds(projection),
  });
  const remainingUserEncryptionKeys =
    await resolveRequiredUserEncryptionTargets({
      identities: remainingUsers,
      refresh: true,
      resolveTrustedUserIdentity: input.resolveTrustedUserIdentity,
    });
  const request = await buildRemoveGroupUserPolicyRequest({
    ...policyContext,
    remainingUserEncryptionKeys,
    remainingUsers,
    removedUserId: input.removedUserId,
  });
  return commitAndCacheGroupPolicyMutation({
    currentUserSecretKey: input.currentUserSecretKey ?? null,
    afterPolicyCommitBeforeCache: input.afterPolicyCommitBeforeCache,
    apiClient: input.apiClient,
    beforePolicyCommit: (head) =>
      input.beforePolicyCommit(head, {
        adminGroupId: policyContext.adminGroupId,
        memberGroupId: policyContext.memberGroupId,
      }),
    currentPolicy: policyContext.currentPolicy,
    execSql: input.execSql,
    externalAuthority: policyContext.externalAuthority,
    groupId: input.groupId,
    prepareContainerMutations: input.prepareContainerMutations,
    request,
    organizationId: input.organizationId,
    policyContext,
    resolveTrustedUserIdentity: input.resolveTrustedUserIdentity,
  });
}

/**
 * Adds or changes one container in the group's signed complete grant set and
 * commits every resulting container rematerialization in the same request.
 */
export async function setOrganizationGroupContainerGrant(input: {
  readonly accessLevel: "admin" | "read" | "write";
  readonly apiClient: PrincipalPolicyReadWriteApi;
  readonly assertCanCommit?: (() => void) | undefined;
  readonly containerId: string;
  /** The signer's KEM secret; it keeps the directory key when verified. */
  readonly currentUserSecretKey: UnwrapSecretKey | null;
  readonly execSql: ExecSql;
  readonly groupId: string;
  readonly organizationId: string;
  readonly prepareContainerMutations: PrepareGroupContainerMutations;
  readonly resolveTrustedUserIdentity: TrustedUserIdentityResolver;
  readonly signerUserId: string;
  readonly signingFingerprint: string;
  readonly signingKeyPair: SigningKeyPair;
}): Promise<AcknowledgedGroupPolicyBundle> {
  const policyContext = await loadGroupPolicyMutationContext({
    apiClient: input.apiClient,
    execSql: input.execSql,
    groupId: input.groupId,
    organizationId: input.organizationId,
    resolveTrustedUserIdentity: input.resolveTrustedUserIdentity,
    signerUserId: input.signerUserId,
    signingFingerprint: input.signingFingerprint,
    signingKeyPair: input.signingKeyPair,
  });
  const request = await buildSetGroupContainerGrantPolicyRequest({
    ...policyContext,
    accessLevel: input.accessLevel,
    containerId: input.containerId,
  });
  return commitAndCacheGroupPolicyMutation({
    currentUserSecretKey: input.currentUserSecretKey,
    apiClient: input.apiClient,
    assertCanCommit: input.assertCanCommit,
    currentPolicy: policyContext.currentPolicy,
    execSql: input.execSql,
    externalAuthority: policyContext.externalAuthority,
    groupId: input.groupId,
    prepareContainerMutations: input.prepareContainerMutations,
    request,
    organizationId: input.organizationId,
    policyContext,
    resolveTrustedUserIdentity: input.resolveTrustedUserIdentity,
  });
}

/**
 * A group losing a container grant rotates its own key in the same request as
 * that container revoke and the rekeys of all remaining grants. This prevents
 * a later member from using the group's still-current key to open a retained
 * wrap from before the revoke.
 */
export async function rotateOrganizationGroupForAccessSetShrink(input: {
  readonly apiClient: PrincipalPolicyReadWriteApi;
  /** The signer's KEM secret; without it the organization directory rotates. */
  readonly currentUserSecretKey?: UnwrapSecretKey | null | undefined;
  readonly execSql: ExecSql;
  readonly groupId: string;
  readonly organizationId: string;
  readonly revokedContainerId: string;
  readonly prepareContainerMutations: PrepareGroupContainerMutations;
  readonly resolveTrustedUserIdentity: TrustedUserIdentityResolver;
  readonly signerUserId: string;
  readonly signingFingerprint: string;
  readonly signingKeyPair: SigningKeyPair;
}): Promise<AcknowledgedGroupPolicyBundle> {
  const policyContext = await loadGroupPolicyMutationContext(input);
  const currentUsers = await resolveRequiredUserIdentities({
    resolveTrustedUserIdentity: input.resolveTrustedUserIdentity,
    userIds: projectionUserIds(policyContext.currentPolicy.currentProjection),
  });
  const currentUserEncryptionKeys = await resolveRequiredUserEncryptionTargets({
    identities: currentUsers,
    refresh: true,
    resolveTrustedUserIdentity: input.resolveTrustedUserIdentity,
  });
  const request = await buildGroupAccessSetShrinkPolicyRequest({
    ...policyContext,
    currentUserEncryptionKeys,
    currentUsers,
    revokedContainerId: input.revokedContainerId,
  });
  return commitAndCacheGroupPolicyMutation({
    ...input,
    currentUserSecretKey: input.currentUserSecretKey ?? null,
    currentPolicy: policyContext.currentPolicy,
    externalAuthority: policyContext.externalAuthority,
    policyContext,
    request,
  });
}
