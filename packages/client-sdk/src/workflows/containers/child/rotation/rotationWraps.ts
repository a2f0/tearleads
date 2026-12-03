import {
  type ContainerAccessManifestState,
  type ContainerDirectGrant,
  type ContainerGrantPrincipalHead,
  type ContainerKeyWrap,
  type ContainerUserRecipientKey,
  compareCanonicalStrings,
  type ReferencedPrincipalHead,
  type ReferencedUserDeviceHead,
} from "@tearleads/crypto";
import type { ContainerKekResponse } from "@tearleads/validators/response";
import {
  wrapContainerKeyToManagedPrincipal,
  wrapContainerKeyToParent,
  wrapContainerKeyToRootUser,
} from "../../../../data/containers/shared/projection";
import type { ProjectionUserKeyResolver } from "../../../../data/keyingProjectionVerification";
import type { PrincipalPolicyCurrentEvidence } from "../../../../data/principalContracts/principalPolicyEvidence";
import {
  resolveCurrentUserEncryptionTarget,
  resolveUserEncryptionTargetForReference,
} from "../../../../data/trustedUserIdentity";

function findPrincipalPolicy(input: {
  operationLabel: string;
  principalPolicies: readonly PrincipalPolicyCurrentEvidence[];
  reference: ReferencedPrincipalHead;
}): PrincipalPolicyCurrentEvidence {
  const policy = input.principalPolicies.find(
    (candidate) =>
      candidate.principalType === input.reference.principalType &&
      candidate.principalId === input.reference.principalId &&
      candidate.version === input.reference.version &&
      candidate.keyEpoch === input.reference.keyEpoch &&
      candidate.stateHash === input.reference.stateHash,
  );
  if (!policy) {
    // Invariant, not a recoverable state: the API commits a container head
    // only when every referenced group head equals the group's current state
    // (packages/api groupReferenceHeads.ts), and a group change that would
    // leave a grant stale is refused unless it rematerializes that container
    // in the same transaction (principalContainerRematerialization.ts). A
    // verified projection therefore always carries the policy its manifest
    // references; a miss means the caller resolved policies for a different
    // head than the manifest it is rotating.
    throw new Error(
      `${input.operationLabel} referenced ${input.reference.principalType} ${input.reference.principalId} at version ${input.reference.version} (key epoch ${input.reference.keyEpoch}), but no verified policy with that head was supplied; the API only commits heads whose group references are current`,
    );
  }
  return policy;
}

function referenceForManagedGrant(input: {
  grant: ContainerDirectGrant;
  operationLabel: string;
  state: ContainerAccessManifestState;
}): ContainerGrantPrincipalHead {
  const reference = input.state.referencedPrincipalHeads.find(
    (candidate) =>
      candidate.principalType === input.grant.subjectType &&
      candidate.principalId === input.grant.subjectId,
  );
  if (reference?.principalType !== "group") {
    throw new Error(
      `${input.operationLabel} referenced principal head is missing`,
    );
  }
  return { ...reference, principalType: "group" };
}

function referenceForUserGrant(input: {
  grant: ContainerDirectGrant;
  operationLabel: string;
  state: ContainerAccessManifestState;
}): ReferencedUserDeviceHead {
  const reference = input.state.referencedUserDeviceHeads.find(
    (candidate) => candidate.userId === input.grant.subjectId,
  );
  if (!reference) {
    throw new Error(
      `${input.operationLabel} referenced user device head is missing for ${input.grant.subjectId}`,
    );
  }
  return reference;
}

export async function collectRotationReferencedUserDeviceHeads(input: {
  readonly directGrants: readonly ContainerDirectGrant[];
  readonly operationLabel: string;
  readonly resolveUserKey: ProjectionUserKeyResolver;
}): Promise<ReferencedUserDeviceHead[]> {
  const directUserIds = [
    ...new Set(
      input.directGrants
        .filter((grant) => grant.subjectType === "user")
        .map((grant) => grant.subjectId),
    ),
  ].sort(compareCanonicalStrings);
  const referencedUserDeviceHeads: ReferencedUserDeviceHead[] = [];
  for (const userId of directUserIds) {
    const userIdentity = await input.resolveUserKey(userId);
    if (!userIdentity) {
      throw new Error(
        `${input.operationLabel} recipient key is missing for direct user grant ${userId}`,
      );
    }
    const targetKey = await resolveCurrentUserEncryptionTarget({
      identity: userIdentity,
      refresh: true,
      userDeviceChain: input.resolveUserKey.userDeviceChain,
    });
    referencedUserDeviceHeads.push({
      userId: targetKey.userId,
      userDeviceStateHash: targetKey.userDeviceStateHash,
      userKeyEpoch: targetKey.userKeyEpoch,
      keyFingerprint: targetKey.keyFingerprint,
    });
  }
  return referencedUserDeviceHeads;
}

export async function buildContainerRotationWraps(input: {
  containerKey: Uint8Array;
  containerKeyEpochId: string;
  manifestHash: string;
  operationLabel: string;
  parentKek: ContainerKekResponse | null;
  parentPublicKey: string | null;
  principalPolicies: readonly PrincipalPolicyCurrentEvidence[];
  resolveUserKey: ProjectionUserKeyResolver;
  state: ContainerAccessManifestState;
}): Promise<{
  readonly userRecipientKeys: ContainerUserRecipientKey[];
  readonly wraps: ContainerKeyWrap[];
}> {
  const userRecipientKeys: ContainerUserRecipientKey[] = [];
  const wraps: ContainerKeyWrap[] = [];
  if (input.parentKek) {
    if (!input.parentPublicKey) {
      throw new Error(
        `${input.operationLabel} parent wrapping public key is missing`,
      );
    }
    wraps.push(
      await wrapContainerKeyToParent({
        containerKey: input.containerKey,
        containerKeyEpochId: input.containerKeyEpochId,
        manifestHash: input.manifestHash,
        parentKek: input.parentKek,
        parentPublicKey: input.parentPublicKey,
      }),
    );
  }

  for (const grant of input.state.directGrants) {
    if (grant.subjectType === "user") {
      const userKey = await input.resolveUserKey(grant.subjectId);
      if (!userKey) {
        throw new Error(
          `${input.operationLabel} recipient key is missing for direct user grant ${grant.subjectId}`,
        );
      }
      const reference = referenceForUserGrant({
        grant,
        operationLabel: input.operationLabel,
        state: input.state,
      });
      const targetKey = await resolveUserEncryptionTargetForReference({
        identity: userKey,
        reference,
        userDeviceChain: input.resolveUserKey.userDeviceChain,
      });
      const recipient = await wrapContainerKeyToRootUser({
        containerKey: input.containerKey,
        containerKeyEpochId: input.containerKeyEpochId,
        manifestHash: input.manifestHash,
        recipientEncapsulationPublicKey: targetKey.publicKey,
        userDeviceStateHash: targetKey.userDeviceStateHash,
        userId: grant.subjectId,
        userKeyEpoch: targetKey.userKeyEpoch,
      });
      userRecipientKeys.push(recipient.userRecipientKey);
      wraps.push(recipient.wrap);
      continue;
    }

    const reference = referenceForManagedGrant({
      grant,
      operationLabel: input.operationLabel,
      state: input.state,
    });
    const policy = findPrincipalPolicy({
      operationLabel: input.operationLabel,
      principalPolicies: input.principalPolicies,
      reference,
    });
    const recipient = await wrapContainerKeyToManagedPrincipal({
      containerKey: input.containerKey,
      containerKeyEpochId: input.containerKeyEpochId,
      manifestHash: input.manifestHash,
      principalEncapsulationPublicKey: policy.state.encapsulationPublicKey,
      principalHead: reference,
    });
    wraps.push(recipient.wrap);
  }

  return {
    userRecipientKeys: userRecipientKeys.sort((left, right) =>
      compareCanonicalStrings(left.userId, right.userId),
    ),
    wraps: wraps.sort((left, right) =>
      compareCanonicalStrings(
        `${left.recipientKind}:${left.recipientId}`,
        `${right.recipientKind}:${right.recipientId}`,
      ),
    ),
  };
}
