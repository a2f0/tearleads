import type { SigningKeyPair } from "@tearleads/crypto";
import type { PutPrincipalPolicyRequest } from "@tearleads/validators/request";
import { assertProjectionVerificationCurrent } from "../../data/keyingProjectionVerification/types";
import {
  scopeDeviceChainOperation,
  type TrustedUserIdentityResolver,
} from "../../data/trustedUserIdentity";
import { createRuntimeGroupMetadataAccess } from "../../workflows/organizations/groupMetadata/groupMetadataRuntime";
import { assertGroupMembershipName } from "../../workflows/organizations/groupNames/groupMembershipName";
import { commitCurrentGroupPolicyMutation } from "../../workflows/organizations/groupPolicy/commitCurrentGroupPolicyMutation";
import {
  buildAddGroupUserPolicyRequest,
  buildGroupAccessSetShrinkPolicyRequest,
  buildRemoveGroupUserPolicyRequest,
  buildRotateGroupKeyPolicyRequest,
} from "../../workflows/organizations/groupPolicy/groupPolicyRequests";
import {
  createRuntimeCurrentGroupMutation,
  type RuntimeCurrentGroupMutationContext,
} from "../../workflows/organizations/principalMutations/runtimeCurrentGroupMutation";
import {
  projectionUserIds,
  resolveRequiredUserEncryptionTargets,
  resolveRequiredUserIdentities,
} from "../../workflows/organizations/trustedOrganizationUsers";
import { unwrapSecretKeysFromRuntimeCrypto } from "../../workflows/shared/runtimeInput";
import type { InternalWorkflowRuntimeInput } from "../runtime/workflowRuntime";
import { preparePrincipalContainerMutations } from "./principalContainerMutations";
import type { GroupMemberAdmission } from "./recipientAdmission";

type CurrentGroupMutation =
  | {
      readonly kind: "add";
      readonly expectedGroupName: string;
      readonly targetUserId: string;
      readonly admission: GroupMemberAdmission;
    }
  | {
      readonly kind: "remove";
      readonly expectedGroupName: string;
      readonly removedUserId: string;
    }
  | { readonly kind: "revoke"; readonly revokedContainerId: string }
  | { readonly kind: "rotate" };

/** Built-in hosts with private custody use bounded current-policy mutation work. */
interface CurrentPrincipalMutationInput {
  readonly runtime: InternalWorkflowRuntimeInput;
  readonly organizationId: string;
  readonly signerDeviceId?: string | undefined;
  readonly signerUserId: string;
  readonly signingFingerprint: string;
  readonly signingKeyPair: SigningKeyPair;
  readonly stillCurrent: () => boolean;
}

/** One attempt at a mutation, with the resolver its add target reads through. */
type MutationAttempt = CurrentPrincipalMutationInput & {
  readonly resolveAddTarget: TrustedUserIdentityResolver;
};

/**
 * One attempt is one device chain operation: an add enrolls its target in
 * Members and in the group, and reads the target's chain from the server once
 * for both. A retry is another attempt and reads it again.
 */
function scopeAttempt(input: CurrentPrincipalMutationInput): MutationAttempt {
  return {
    ...input,
    resolveAddTarget: scopeDeviceChainOperation(
      input.runtime.resolveTrustedUserIdentity,
    ),
  };
}

export function createCurrentPrincipalMutation(
  input: CurrentPrincipalMutationInput,
) {
  const mutate = createRuntimeCurrentGroupMutation(input.runtime);
  if (!mutate) return undefined;
  return (groupId: string, mutation: CurrentGroupMutation) =>
    mutate(
      {
        groupId,
        organizationId: input.organizationId,
        signerUserId: input.signerUserId,
        stillCurrent: input.stillCurrent,
      },
      async (context) => {
        const attempt = scopeAttempt(input);
        const prepareChange = async (
          selected: RuntimeCurrentGroupMutationContext,
          change: CurrentGroupMutation,
        ) => ({
          context: selected,
          request: await buildCurrentMutationRequest(attempt, selected, change),
          prepareContainerMutations: (
            nextPolicy: Parameters<
              typeof preparePrincipalContainerMutations
            >[0]["nextPolicy"],
            preceding?: Parameters<
              typeof preparePrincipalContainerMutations
            >[0]["preceding"],
          ) =>
            preparePrincipalContainerMutations({
              preceding,
              currentPolicy: selected.currentPolicy,
              nextPolicy,
              groupId: selected.currentPolicy.currentState.principalId,
              organizationId: input.organizationId,
              policyOperation: selected.policyOperation,
              runtime: input.runtime,
              stillCurrent: selected.stillCurrent,
              recitationStillCurrent: input.stillCurrent,
              resolveAuthoredPolicyReferences:
                selected.resolveAuthoredPolicyReferences,
              revokedContainerId:
                change.kind === "revoke"
                  ? change.revokedContainerId
                  : undefined,
            }),
        });
        const members = await admitCurrentMembers(groupId, context, mutation);
        const stillCurrent = () =>
          context.stillCurrent() && (members?.stillCurrent() ?? true);
        const primary = await prepareChange(context, mutation);
        assertProjectionVerificationCurrent(stillCurrent);
        let member: Awaited<ReturnType<typeof prepareChange>> | undefined;
        if (
          mutation.kind === "add" &&
          members &&
          groupId !== context.memberGroupId &&
          !members.currentPolicy.currentProjection.some(
            (entry) => entry.userId === mutation.targetUserId,
          )
        ) {
          // Preparation awaited identities/metadata; recheck direct self/link
          // admission at fresh enrollment even though the Members view is reused.
          await mutation.admission(members.currentPolicy);
          member = await prepareChange(members, {
            ...mutation,
            expectedGroupName: "Members",
          });
        }
        assertProjectionVerificationCurrent(stillCurrent);
        const response = await commitCurrentGroupPolicyMutation({
          ...input,
          apiClient: input.runtime.apiClient,
          currentUserSecretKey: unwrapSecretKeysFromRuntimeCrypto(
            input.runtime.crypto,
          ),
          groupId,
          ...primary,
          member,
          resolveTrustedUserIdentity: input.runtime.resolveTrustedUserIdentity,
        });
        return { response };
      },
    );
}

async function admitCurrentMembers(
  groupId: string,
  context: RuntimeCurrentGroupMutationContext,
  mutation: CurrentGroupMutation,
) {
  if (mutation.kind !== "add") return undefined;
  const members =
    groupId === context.memberGroupId
      ? context
      : await context.loadGroup(context.memberGroupId);
  await mutation.admission(members.currentPolicy);
  assertProjectionVerificationCurrent(context.stillCurrent);
  assertProjectionVerificationCurrent(members.stillCurrent);
  return members;
}

async function buildAddMemberPolicyRequest(
  input: MutationAttempt,
  shared: RuntimeCurrentGroupMutationContext & {
    readonly signerDeviceId?: string | undefined;
    readonly signerUserId: string;
    readonly signingFingerprint: string;
    readonly signingKeyPair: CurrentPrincipalMutationInput["signingKeyPair"];
  },
  targetUserId: string,
): Promise<PutPrincipalPolicyRequest> {
  const resolveTrustedUserIdentity = input.resolveAddTarget;
  const currentUserSecretKey = unwrapSecretKeysFromRuntimeCrypto(
    input.runtime.crypto,
  );
  if (!currentUserSecretKey) {
    throw new Error("Organization encryption context is unavailable");
  }
  const identities = await resolveRequiredUserIdentities({
    resolveTrustedUserIdentity,
    userIds: [
      ...projectionUserIds(shared.currentPolicy.currentProjection),
      targetUserId,
    ],
  });
  const targetUser = identities.find(
    (identity) => identity.userId === targetUserId,
  );
  if (!targetUser) throw new Error("Group target identity is unavailable");
  // The target's head is read from the server once per operation: the API
  // refuses an envelope wrapped to anything but its current key epoch.
  const userEncryptionKeys = await resolveRequiredUserEncryptionTargets({
    identities,
    refreshUserIds: new Set([targetUserId]),
    resolveTrustedUserIdentity,
  });
  const targetUserEncryptionKey = userEncryptionKeys.find(
    (target) => target.userId === targetUserId,
  );
  if (!targetUserEncryptionKey) {
    throw new Error("Group target encryption key is unavailable");
  }
  const currentUsers = identities.filter(
    (identity) => identity.userId !== targetUserId,
  );
  return buildAddGroupUserPolicyRequest({
    ...shared,
    currentUserEncryptionKeys: userEncryptionKeys.filter(
      (target) => target.userId !== targetUserId,
    ),
    currentUserSecretKey,
    targetUser,
    targetUserEncryptionKey,
    currentUsers,
    refreshCurrentUserEncryptionKeys: () =>
      resolveRequiredUserEncryptionTargets({
        identities: currentUsers,
        refresh: true,
        resolveTrustedUserIdentity: input.runtime.resolveTrustedUserIdentity,
      }),
    reportSecurityIncident: input.runtime.util.reportSecurityIncident,
  });
}

async function buildCurrentMutationRequest(
  input: MutationAttempt,
  context: RuntimeCurrentGroupMutationContext,
  mutation: CurrentGroupMutation,
): Promise<PutPrincipalPolicyRequest> {
  const shared = {
    ...context,
    signerDeviceId: input.signerDeviceId,
    signerUserId: input.signerUserId,
    signingFingerprint: input.signingFingerprint,
    signingKeyPair: input.signingKeyPair,
  };
  if (mutation.kind !== "revoke" && mutation.kind !== "rotate") {
    await assertGroupMembershipName(
      context.currentPolicy,
      mutation.expectedGroupName,
      createRuntimeGroupMetadataAccess(
        input.runtime,
        input.organizationId,
        context.stillCurrent,
        context.verifyMetadataContainer,
      ).readName,
    );
  }
  if (mutation.kind === "add") {
    return buildAddMemberPolicyRequest(input, shared, mutation.targetUserId);
  }
  const resolveUsers = (userIds: readonly string[]) =>
    resolveRequiredUserIdentities({
      resolveTrustedUserIdentity: input.runtime.resolveTrustedUserIdentity,
      userIds,
    });
  const resolveEncryptionKeys = (
    identities: Awaited<ReturnType<typeof resolveUsers>>,
    refresh = false,
  ) =>
    resolveRequiredUserEncryptionTargets({
      identities,
      refresh,
      resolveTrustedUserIdentity: input.runtime.resolveTrustedUserIdentity,
    });
  const projection = context.currentPolicy.currentProjection;
  if (mutation.kind === "remove") {
    const remainingUsers = await resolveUsers(
      projectionUserIds(
        projection.filter((member) => member.userId !== mutation.removedUserId),
      ),
    );
    return buildRemoveGroupUserPolicyRequest({
      ...shared,
      removedUserId: mutation.removedUserId,
      remainingUserEncryptionKeys: await resolveEncryptionKeys(
        remainingUsers,
        true,
      ),
      remainingUsers,
    });
  }
  const currentUsers = await resolveUsers(projectionUserIds(projection));
  if (mutation.kind === "rotate") {
    return buildRotateGroupKeyPolicyRequest({
      ...shared,
      currentUserEncryptionKeys: await resolveEncryptionKeys(
        currentUsers,
        true,
      ),
      currentUsers,
    });
  }
  return buildGroupAccessSetShrinkPolicyRequest({
    ...shared,
    revokedContainerId: mutation.revokedContainerId,
    currentUserEncryptionKeys: await resolveEncryptionKeys(currentUsers, true),
    currentUsers,
  });
}
