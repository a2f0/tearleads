import {
  KeyingVerificationError,
  type PrincipalPolicySignerPublicKey,
  parseArtifactSigner,
  type SigningKeyPair,
  type VerifiedPrincipalPolicyCurrent,
} from "@tearleads/crypto";
import type { PutPrincipalPolicyRequest } from "@tearleads/validators/request";
import {
  committedReadModelDelta,
  type OrganizationReadModelDeltaResponse,
  type PrincipalPolicyMutationResponse,
} from "@tearleads/validators/response";
import { assertProjectionVerificationCurrent } from "../../../data/keyingProjectionVerification/types";
import {
  buildOrganizationGroupDirectoryPolicyRequest,
  replaceOrganizationGroupHead,
} from "../../../data/principals/organizationGroupDirectoryRequest";
import { ProjectionDependencyUnavailableError } from "../../../data/shared/dependencyUnavailable";
import type { UnwrapSecretKey } from "../../../data/shared/unwrapSecretKeys";
import type { TrustedUserIdentityResolver } from "../../../data/trustedUserIdentity";
import type {
  PreparedPrincipalContainerRematerializationBatch,
  PrincipalRematerializationPredecessor,
} from "../../containers/rematerialization";
import { assertAuthoredPrincipalMutationReceipt } from "../principalMutations/principalMutationReceipt";
import type { RuntimeCurrentGroupMutationContext } from "../principalMutations/runtimeCurrentGroupMutation";
import {
  projectionUserIds,
  resolveRequiredUserEncryptionTargets,
  resolveRequiredUserIdentities,
} from "../trustedOrganizationUsers";
import { prepareAuthoredGroupPolicy } from "./groupPolicyMutationAcknowledgement";
import {
  type PrincipalPolicyReadWriteApi,
  submitGroupPolicyCommit,
} from "./groupPolicyMutationContext";
import { groupPolicyMutationHead } from "./groupPolicyMutationHead";

interface GroupPolicyChange {
  readonly context: RuntimeCurrentGroupMutationContext;
  readonly request: PutPrincipalPolicyRequest;
  readonly prepareContainerMutations: (
    nextPolicy: VerifiedPrincipalPolicyCurrent,
    preceding?: PrincipalRematerializationPredecessor | undefined,
  ) => Promise<PreparedPrincipalContainerRematerializationBatch>;
}

interface CommitInput extends GroupPolicyChange {
  readonly member?: GroupPolicyChange | undefined;
  readonly apiClient: PrincipalPolicyReadWriteApi;
  readonly groupId: string;
  readonly organizationId: string;
  readonly signerDeviceId?: string | undefined;
  readonly signerUserId: string;
  readonly signingFingerprint: string;
  readonly signingKeyPair: SigningKeyPair;
  /** The signer's KEM secret; it keeps the directory key when admins grow. */
  readonly currentUserSecretKey: UnwrapSecretKey | null;
  readonly resolveTrustedUserIdentity: TrustedUserIdentityResolver;
}

/** The group's acknowledgement, with the read-model delta the commit carried. */
export type CommittedGroupPolicy = PrincipalPolicyMutationResponse & {
  readonly readModel?: OrganizationReadModelDeltaResponse | undefined;
};

async function resolveCommittedPolicySigner(
  input: CommitInput,
): Promise<PrincipalPolicySignerPublicKey> {
  if (parseArtifactSigner(input.request.state.signerDeviceId).kind === "root") {
    const trusted = await input.resolveTrustedUserIdentity(input.signerUserId);
    if (!trusted) {
      throw new ProjectionDependencyUnavailableError(
        `Group policy signer identity is unavailable for ${input.signerUserId}`,
      );
    }
    if (trusted.signingKeyFingerprint !== input.signingFingerprint) {
      throw new KeyingVerificationError(
        "signer_mismatch",
        "Group policy signer identity does not match trusted pin",
      );
    }
    return {
      userId: input.signerUserId,
      signingKeyFingerprint: trusted.signingKeyFingerprint,
      signingPublicKey: trusted.signingPublicKey,
    };
  }
  return {
    userId: input.signerUserId,
    signingKeyFingerprint: input.signingFingerprint,
    signingPublicKey: input.signingKeyPair.signingPublicKey,
  };
}

/** Commit and retain the group, optional roster enrollment and directory together. */
export async function commitCurrentGroupPolicyMutation(
  input: CommitInput,
): Promise<CommittedGroupPolicy> {
  const { context } = input;
  assertProjectionVerificationCurrent(context.stillCurrent);
  const signer = await resolveCommittedPolicySigner(input);
  const member = input.member
    ? await prepareChange(input.member, signer)
    : null;
  const { expectedHead, prepared } = await prepareChange(
    input,
    signer,
    member?.preceding,
  );
  const organizationRequest = await prepareDirectory(
    input,
    expectedHead,
    member?.expectedHead,
  );
  assertProjectionVerificationCurrent(context.stillCurrent);
  const response = await submitGroupPolicyCommit({
    apiClient: input.apiClient,
    groupId: input.groupId,
    organizationId: input.organizationId,
    request: input.request,
    organizationRequest,
    memberRequest: input.member?.request,
    // A compound retry must rebuild both batches' shared speculative heads.
    // Refuse the whole transaction if a damaged-key repair needs extra rekeys;
    // ordinary adds preserve key epochs and need no descendant carry retry.
    carryDescendantRekeys: member ? undefined : prepared.carry,
    refreshContainerMutations: member
      ? undefined
      : prepared.refreshAfterConflict,
    stillCurrent: context.stillCurrent,
  });
  if (!response) throw new Error("Group policy update failed");
  assertProjectionVerificationCurrent(context.stillCurrent);
  await assertAuthoredPrincipalMutationReceipt(
    {
      groupPolicy: input.request,
      organizationPolicy: organizationRequest,
      ...(input.member ? { memberPolicy: input.member.request } : {}),
    },
    response,
  );
  await context.retainAcknowledged({
    additionalGroups:
      input.member && response.memberPolicy
        ? [
            {
              ...input.member.context.groupRetention,
              request: input.member.request,
              response: response.memberPolicy,
              retiredContainerIds: member?.prepared.retiredContainerIds,
            },
          ]
        : [],
    request: input.request,
    organizationRequest,
    response,
    retiredContainerIds: prepared.retiredContainerIds,
  });
  if (member && response.memberPolicy) {
    await member.prepared.acknowledge(
      response.memberPolicy.containerMutations,
      context.stillCurrent,
    );
  }
  await prepared.acknowledge(
    response.groupPolicy.containerMutations,
    context.stillCurrent,
  );
  assertProjectionVerificationCurrent(context.stillCurrent);
  const readModel = committedReadModelDelta(
    response.readModel,
    input.organizationId,
  );
  return readModel
    ? { ...response.groupPolicy, readModel }
    : response.groupPolicy;
}

async function prepareChange(
  change: GroupPolicyChange,
  signer: PrincipalPolicySignerPublicKey,
  preceding?: PrincipalRematerializationPredecessor,
) {
  const expectedHead = await groupPolicyMutationHead(change.request);
  const nextPolicy = await prepareAuthoredGroupPolicy({
    verifiedCurrentPolicy: change.context.verifiedCurrentPolicy,
    expectedHead,
    request: change.request,
    signerPublicKeys: [signer],
    externalAuthority: change.context.externalAuthority,
    localPolicyCheckpoint: change.context.localPolicyCheckpoint,
    stillCurrent: change.context.stillCurrent,
  });
  const authored = [
    ...(preceding?.authored ?? []),
    {
      organizationId: change.context.organizationDescriptor.organizationId,
      policy: nextPolicy,
      dependencies: [
        change.context.organizationCurrent.policy,
        change.context.adminCurrent.policy,
      ],
      stillCurrent: change.context.stillCurrent,
    },
  ];
  // A level the batch plans under its own rotation cites this successor
  // before the transaction commits, so the batch resolves it as authored,
  // exactly as the next group in a compound transaction does (#2646).
  const prepared = await change.prepareContainerMutations(nextPolicy, {
    policies: preceding?.policies ?? [],
    projections: preceding?.projections ?? [],
    knownContainerKeks: preceding?.knownContainerKeks ?? new Map(),
    authored,
  });
  change.request.containerMutations = [...prepared.requests];
  return {
    expectedHead,
    prepared,
    preceding: prepared.preceding
      ? { ...prepared.preceding, authored }
      : undefined,
  };
}

async function prepareDirectory(
  input: CommitInput,
  expectedHead: Awaited<ReturnType<typeof groupPolicyMutationHead>>,
  memberHead: Awaited<ReturnType<typeof groupPolicyMutationHead>> | undefined,
) {
  const { context } = input;
  if (
    input.member &&
    (input.member.context.currentPolicy.currentState.principalId !==
      context.memberGroupId ||
      input.member.context.organizationCurrent.current.currentState
        .stateHash !==
        context.organizationCurrent.current.currentState.stateHash)
  )
    throw new Error(
      "Roster and group changes must share the same organization policy",
    );
  let groupHeads = replaceOrganizationGroupHead({
    descriptor: context.organizationDescriptor,
    nextHead: expectedHead,
  });
  if (memberHead)
    groupHeads = replaceOrganizationGroupHead({
      descriptor: { ...context.organizationDescriptor, groupHeads },
      nextHead: memberHead,
    });
  const adminProjection = context.isOrganizationAdminsGroup
    ? input.request.projection
    : context.adminCurrent.current.currentProjection;
  const adminUsers = await resolveRequiredUserIdentities({
    resolveTrustedUserIdentity: input.resolveTrustedUserIdentity,
    userIds: projectionUserIds(adminProjection),
  });
  const adminUserEncryptionKeys = await resolveRequiredUserEncryptionTargets({
    identities: adminUsers,
    resolveTrustedUserIdentity: input.resolveTrustedUserIdentity,
  });
  return buildOrganizationGroupDirectoryPolicyRequest({
    adminProjection,
    adminUserEncryptionKeys,
    adminUsers,
    currentPolicy: context.organizationCurrent.current,
    currentUserSecretKey: input.currentUserSecretKey,
    descriptor: context.organizationDescriptor,
    groupHeads,
    refreshAdminUserEncryptionKeys: () =>
      resolveRequiredUserEncryptionTargets({
        identities: adminUsers,
        refresh: true,
        resolveTrustedUserIdentity: input.resolveTrustedUserIdentity,
      }),
    signerDeviceId: input.signerDeviceId,
    signerUserId: input.signerUserId,
    signingFingerprint: input.signingFingerprint,
    signingKeyPair: input.signingKeyPair,
  });
}
