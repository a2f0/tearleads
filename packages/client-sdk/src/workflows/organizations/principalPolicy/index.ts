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
import type { UnwrapSecretKey } from "../../../data/shared/unwrapSecretKeys";
import type { ExecSql } from "../../../data/sqlite/sqlSchema";
import type { TrustedUserIdentityResolver } from "../../../data/trustedUserIdentity";
import { prepareAuthoredGroupPolicy } from "../groupPolicy/groupPolicyMutationAcknowledgement";
import {
  type AcknowledgedGroupPolicyBundle,
  cacheGroupPolicy,
  commitGroupPolicyMutation,
  loadGroupPolicyMutationContext,
  type PrincipalPolicyReadWriteApi,
} from "../groupPolicy/groupPolicyMutationContext";
import { groupPolicyMutationHead } from "../groupPolicy/groupPolicyMutationHead";
import { buildSetGroupContainerGrantPolicyRequest } from "../groupPolicy/groupPolicyRequests";
import {
  createUserEncryptionTargetsRefresher,
  projectionUserIds,
  resolveRequiredUserEncryptionTargets,
  resolveRequiredUserIdentities,
} from "../trustedOrganizationUsers";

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
      signerDeviceId: input.policyContext.signerDeviceId,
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
  readonly signerDeviceId?: string | undefined;
  readonly signerUserId: string;
  readonly signingFingerprint: string;
  readonly signingKeyPair: SigningKeyPair;
}): Promise<AcknowledgedGroupPolicyBundle> {
  const policyContext = await loadGroupPolicyMutationContext(input);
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
