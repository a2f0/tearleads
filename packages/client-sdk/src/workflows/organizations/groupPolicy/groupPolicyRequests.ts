import {
  generateKemSeedAndKeyPair,
  KeyingVerificationError,
  type PrincipalPolicyExternalAuthority,
  toFingerprint,
  wrapDekForRecipients,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import type {
  PrincipalContainerGrantRequest,
  PrincipalProjectionMemberRequest,
  PutPrincipalPolicyRequest,
} from "@tearleads/validators/request";
import { createPrincipalProjectionMember } from "../../../data/principalContracts/principalIdentityCommitments";
import { principalSecretKeyMatchesState } from "../../../data/principals/principalKeyValidation";
import {
  rewrapProjectionMemberEnvelopes,
  toRecipientEntries,
} from "../../../data/principals/principalPolicyRecipients";
import { signedGroupPolicyRequest } from "../../../data/principals/principalPolicyRequest";
import type { SecurityIncidentReporter } from "../../../data/shared/securityIncidents";
import {
  cloneUnwrapSecretKeys,
  type UnwrapSecretKey,
  unwrapDekWithSecretKeys,
} from "../../../data/shared/unwrapSecretKeys";
import type {
  TrustedUserIdentity,
  UserEncryptionKeyTarget,
} from "../../../data/trustedUserIdentity";
import { isDirectGroupAdmin } from "./groupMutationAuthorization";
import {
  type BuildGroupMembershipMutationInput,
  withVerifiedGroupMutation,
} from "./groupPolicyMutationEvidence";

type BuildAddGroupUserPolicyInput = BuildGroupMembershipMutationInput & {
  readonly currentUserEncryptionKeys: ReadonlyArray<UserEncryptionKeyTarget>;
  readonly currentUsers: ReadonlyArray<TrustedUserIdentity>;
  readonly currentUserSecretKey: UnwrapSecretKey;
  readonly refreshCurrentUserEncryptionKeys?:
    | (() => Promise<ReadonlyArray<UserEncryptionKeyTarget>>)
    | undefined;
  readonly reportSecurityIncident?: SecurityIncidentReporter | undefined;
  readonly targetUser: TrustedUserIdentity;
  readonly targetUserEncryptionKey: UserEncryptionKeyTarget;
};

/**
 * The signed policy commits both the group's public key and the member
 * envelopes that are supposed to wrap its secret. An envelope that unwraps to
 * a different secret means a prior admin (or the server) published a policy
 * whose envelopes do not match its signed key. Rotating repairs the group, but
 * the mismatch is evidence and is recorded before the repair proceeds.
 */
async function reportPrincipalEnvelopeMismatch(
  input: BuildAddGroupUserPolicyInput,
): Promise<void> {
  const state = input.currentPolicy.currentState;
  await input.reportSecurityIncident?.(
    new KeyingVerificationError(
      "object_mismatch",
      "Group member envelope does not unwrap the signed principal key",
    ),
    {
      evidenceHashes: {
        principalKeyFingerprint: state.keyFingerprint,
        principalStateHash: state.stateHash,
      },
      objectId: state.principalId,
      objectKind: "principal",
      operation: "group.policy.envelope_mismatch",
    },
  );
}

function hasAdmin(
  projection: ReadonlyArray<PrincipalProjectionMemberRequest>,
): boolean {
  return projection.some((member) => member.role === "admin");
}

function requireExternalAuthority(
  authority: PrincipalPolicyExternalAuthority | undefined,
): PrincipalPolicyExternalAuthority {
  if (!authority) {
    throw new Error("External principal authority could not be verified");
  }
  return authority;
}

async function buildRotatedKeyGroupPolicyRequest(
  input: BuildGroupMembershipMutationInput,
  projection: ReadonlyArray<PrincipalProjectionMemberRequest>,
  users: ReadonlyArray<TrustedUserIdentity>,
  userEncryptionKeys: ReadonlyArray<UserEncryptionKeyTarget>,
  grants = input.currentPolicy.currentGrants,
): Promise<PutPrincipalPolicyRequest> {
  const groupKem = generateKemSeedAndKeyPair();
  const memberEnvelopes = await rewrapProjectionMemberEnvelopes({
    projection,
    secretKey: groupKem.secretKey,
    userEncryptionKeys,
    users,
  });
  return signedGroupPolicyRequest({
    currentPolicy: input.currentPolicy,
    encapsulationPublicKey: bytesToBase64(groupKem.publicKey),
    externalAuthority: isDirectGroupAdmin(
      input.currentPolicy,
      input.signerUserId,
    )
      ? null
      : requireExternalAuthority(input.externalAuthority).currentHead,
    keyEpoch: input.currentPolicy.currentState.keyEpoch + 1,
    keyFingerprint: await toFingerprint(groupKem.publicKey),
    grants,
    memberEnvelopes,
    payloadCiphertext: input.currentPolicy.currentPayload.ciphertext,
    principalId: input.currentPolicy.currentState.principalId,
    projection,
    signedAt: new Date().toISOString(),
    signerDeviceId: input.signerDeviceId,
    signerUserId: input.signerUserId,
    signingFingerprint: input.signingFingerprint,
    signingKeyPair: input.signingKeyPair,
  });
}

function isCorruptGroupEnvelopeUnwrapError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "OperationError") return true;
  return (
    error.message === "Recipient KEM ciphertext has invalid length" ||
    error.message === "Wrapped key ciphertext is too short" ||
    error.message === "Wrapped key material is empty"
  );
}

function hasMismatchedMemberUserKeyEpoch(
  currentPolicy: BuildAddGroupUserPolicyInput["currentPolicy"],
  currentUserEncryptionKeys: ReadonlyArray<UserEncryptionKeyTarget>,
): boolean {
  const currentKeysByUserId = new Map(
    currentUserEncryptionKeys.map((target) => [target.userId, target]),
  );
  return currentPolicy.currentMemberEnvelopes.envelopes.some((envelope) => {
    const target = currentKeysByUserId.get(envelope.userId);
    return (
      target !== undefined &&
      (target.userKeyEpoch !== envelope.userKeyEpoch ||
        target.keyFingerprint !== envelope.memberKeyFingerprint)
    );
  });
}

function hasStrictlyStaleMemberUserKeyEpoch(
  currentPolicy: BuildAddGroupUserPolicyInput["currentPolicy"],
  currentUserEncryptionKeys: ReadonlyArray<UserEncryptionKeyTarget>,
): boolean {
  const currentKeysByUserId = new Map(
    currentUserEncryptionKeys.map((target) => [target.userId, target]),
  );
  return currentPolicy.currentMemberEnvelopes.envelopes.some((envelope) => {
    const target = currentKeysByUserId.get(envelope.userId);
    return (
      target !== undefined &&
      (target.userKeyEpoch > envelope.userKeyEpoch ||
        (target.userKeyEpoch === envelope.userKeyEpoch &&
          target.keyFingerprint !== envelope.memberKeyFingerprint))
    );
  });
}

async function resolveAddMemberEpochRefresh(
  input: BuildAddGroupUserPolicyInput,
): Promise<{
  readonly currentUserEncryptionKeys: ReadonlyArray<UserEncryptionKeyTarget>;
  readonly refreshed: boolean;
  readonly shouldRotate: boolean;
}> {
  if (
    !hasMismatchedMemberUserKeyEpoch(
      input.currentPolicy,
      input.currentUserEncryptionKeys,
    )
  ) {
    return {
      currentUserEncryptionKeys: input.currentUserEncryptionKeys,
      refreshed: false,
      shouldRotate: false,
    };
  }
  if (input.refreshCurrentUserEncryptionKeys) {
    const freshKeys = await input.refreshCurrentUserEncryptionKeys();
    return {
      currentUserEncryptionKeys: freshKeys,
      refreshed: true,
      shouldRotate: hasMismatchedMemberUserKeyEpoch(
        input.currentPolicy,
        freshKeys,
      ),
    };
  }
  return {
    currentUserEncryptionKeys: input.currentUserEncryptionKeys,
    refreshed: false,
    shouldRotate: hasStrictlyStaleMemberUserKeyEpoch(
      input.currentPolicy,
      input.currentUserEncryptionKeys,
    ),
  };
}

async function buildDirectAdminAddGroupUserPolicyRequest(
  input: BuildAddGroupUserPolicyInput,
  projection: ReadonlyArray<PrincipalProjectionMemberRequest>,
  targetKey: string,
): Promise<PutPrincipalPolicyRequest> {
  const allUsers = [...input.currentUsers, input.targetUser];
  const epochCheck = await resolveAddMemberEpochRefresh(input);
  let currentUserEncryptionKeys = epochCheck.currentUserEncryptionKeys;
  if (epochCheck.shouldRotate) {
    return buildRotatedKeyGroupPolicyRequest(input, projection, allUsers, [
      ...currentUserEncryptionKeys,
      input.targetUserEncryptionKey,
    ]);
  }
  let groupSecretKey: Uint8Array | null = null;
  try {
    groupSecretKey = await unwrapDekWithSecretKeys(
      toRecipientEntries(input.currentPolicy.currentMemberEnvelopes.envelopes),
      input.currentUserSecretKey,
    );
  } catch (error) {
    if (!isCorruptGroupEnvelopeUnwrapError(error)) {
      throw error;
    }
  }
  if (
    groupSecretKey === null ||
    !(await principalSecretKeyMatchesState(
      groupSecretKey,
      input.currentPolicy.currentState,
    ))
  ) {
    await reportPrincipalEnvelopeMismatch(input);
    if (!epochCheck.refreshed && input.refreshCurrentUserEncryptionKeys) {
      currentUserEncryptionKeys =
        await input.refreshCurrentUserEncryptionKeys();
    }
    return buildRotatedKeyGroupPolicyRequest(input, projection, allUsers, [
      ...currentUserEncryptionKeys,
      input.targetUserEncryptionKey,
    ]);
  }
  const [targetEnvelope] = await wrapDekForRecipients(groupSecretKey, [
    input.targetUserEncryptionKey.publicKey,
  ]);

  if (!targetEnvelope) {
    throw new Error("Failed to wrap group key for target user");
  }

  const memberEnvelopes = [
    ...input.currentPolicy.currentMemberEnvelopes.envelopes.filter(
      (envelope) => envelope.userId !== targetKey,
    ),
    {
      userId: input.targetUser.userId,
      userDeviceStateHash: input.targetUserEncryptionKey.userDeviceStateHash,
      userKeyEpoch: input.targetUserEncryptionKey.userKeyEpoch,
      memberKeyFingerprint: targetEnvelope.keyFingerprint,
      kemCipherText: bytesToBase64(targetEnvelope.kemCipherText),
      wrappedKey: bytesToBase64(targetEnvelope.wrappedKey),
    },
  ];
  return signedGroupPolicyRequest({
    currentPolicy: input.currentPolicy,
    encapsulationPublicKey:
      input.currentPolicy.currentState.encapsulationPublicKey,
    externalAuthority: null,
    keyEpoch: input.currentPolicy.currentState.keyEpoch,
    keyFingerprint: input.currentPolicy.currentState.keyFingerprint,
    grants: input.currentPolicy.currentGrants,
    memberEnvelopes,
    payloadCiphertext: input.currentPolicy.currentPayload.ciphertext,
    principalId: input.currentPolicy.currentState.principalId,
    projection,
    signedAt: new Date().toISOString(),
    signerDeviceId: input.signerDeviceId,
    signerUserId: input.signerUserId,
    signingFingerprint: input.signingFingerprint,
    signingKeyPair: input.signingKeyPair,
  });
}

export async function buildAddGroupUserPolicyRequest(
  input: BuildAddGroupUserPolicyInput,
): Promise<PutPrincipalPolicyRequest> {
  const clonedSecretKeys = cloneUnwrapSecretKeys(input.currentUserSecretKey);
  input = {
    ...input,
    currentUserEncryptionKeys: structuredClone(input.currentUserEncryptionKeys),
    currentUsers: structuredClone(input.currentUsers),
    currentUserSecretKey: clonedSecretKeys,
    targetUser: structuredClone(input.targetUser),
    targetUserEncryptionKey: structuredClone(input.targetUserEncryptionKey),
  };
  try {
    return await withVerifiedGroupMutation(input, async (input) => {
      const targetKey = input.targetUser.userId;
      const currentProjection = input.currentPolicy.currentProjection;
      if (currentProjection.some((member) => member.userId === targetKey)) {
        throw new Error("User is already a group member");
      }

      const projection = [
        ...currentProjection,
        await createPrincipalProjectionMember(
          input.targetUser,
          input.isOrganizationAdminsGroup ? "admin" : "member",
        ),
      ];

      if (isDirectGroupAdmin(input.currentPolicy, input.signerUserId)) {
        return buildDirectAdminAddGroupUserPolicyRequest(
          input,
          projection,
          targetKey,
        );
      }
      const currentUserEncryptionKeys = input.refreshCurrentUserEncryptionKeys
        ? await input.refreshCurrentUserEncryptionKeys()
        : input.currentUserEncryptionKeys;
      return buildRotatedKeyGroupPolicyRequest(
        input,
        projection,
        [...input.currentUsers, input.targetUser],
        [...currentUserEncryptionKeys, input.targetUserEncryptionKey],
      );
    });
  } finally {
    for (const key of clonedSecretKeys) {
      key.fill(0);
    }
  }
}

export async function buildRemoveGroupUserPolicyRequest(
  input: BuildGroupMembershipMutationInput & {
    readonly remainingUserEncryptionKeys: ReadonlyArray<UserEncryptionKeyTarget>;
    readonly remainingUsers: ReadonlyArray<TrustedUserIdentity>;
    readonly removedUserId: string;
  },
): Promise<PutPrincipalPolicyRequest> {
  input = {
    ...input,
    remainingUserEncryptionKeys: structuredClone(
      input.remainingUserEncryptionKeys,
    ),
    remainingUsers: structuredClone(input.remainingUsers),
  };
  return withVerifiedGroupMutation(input, async (input) => {
    const key = input.removedUserId;
    const projection = input.currentPolicy.currentProjection.filter(
      (member) => member.userId !== key,
    );

    if (projection.length === input.currentPolicy.currentProjection.length) {
      throw new Error("User is not a group member");
    }

    if (
      hasAdmin(input.currentPolicy.currentProjection) &&
      !hasAdmin(projection)
    ) {
      throw new Error("Cannot remove the last group admin");
    }

    return buildRotatedKeyGroupPolicyRequest(
      input,
      projection,
      input.remainingUsers,
      input.remainingUserEncryptionKeys,
    );
  });
}

export async function buildRotateGroupKeyPolicyRequest(
  input: BuildGroupMembershipMutationInput & {
    readonly currentUserEncryptionKeys: ReadonlyArray<UserEncryptionKeyTarget>;
    readonly currentUsers: ReadonlyArray<TrustedUserIdentity>;
  },
): Promise<PutPrincipalPolicyRequest> {
  input = {
    ...input,
    currentUserEncryptionKeys: structuredClone(input.currentUserEncryptionKeys),
    currentUsers: structuredClone(input.currentUsers),
  };
  return withVerifiedGroupMutation(input, async (input) => {
    return buildRotatedKeyGroupPolicyRequest(
      input,
      [...input.currentPolicy.currentProjection],
      input.currentUsers,
      input.currentUserEncryptionKeys,
    );
  });
}

export async function buildGroupAccessSetShrinkPolicyRequest(
  input: BuildGroupMembershipMutationInput & {
    readonly currentUserEncryptionKeys: ReadonlyArray<UserEncryptionKeyTarget>;
    readonly currentUsers: ReadonlyArray<TrustedUserIdentity>;
    readonly revokedContainerId: string;
  },
): Promise<PutPrincipalPolicyRequest> {
  input = {
    ...input,
    currentUserEncryptionKeys: structuredClone(input.currentUserEncryptionKeys),
    currentUsers: structuredClone(input.currentUsers),
  };
  return withVerifiedGroupMutation(input, async (input) => {
    return buildRotatedKeyGroupPolicyRequest(
      input,
      [...input.currentPolicy.currentProjection],
      input.currentUsers,
      input.currentUserEncryptionKeys,
      input.currentPolicy.currentGrants.filter(
        (grant) => grant.containerId !== input.revokedContainerId,
      ),
    );
  });
}

/** Signs a complete successor grant projection without rotating group key material. */
export async function buildSetGroupContainerGrantPolicyRequest(
  input: BuildGroupMembershipMutationInput & {
    readonly accessLevel: PrincipalContainerGrantRequest["accessLevel"];
    readonly containerId: string;
  },
): Promise<PutPrincipalPolicyRequest> {
  return withVerifiedGroupMutation(input, async (input) => {
    const grants = [
      ...input.currentPolicy.currentGrants.filter(
        (grant) => grant.containerId !== input.containerId,
      ),
      { accessLevel: input.accessLevel, containerId: input.containerId },
    ];
    return signedGroupPolicyRequest({
      currentPolicy: input.currentPolicy,
      encapsulationPublicKey:
        input.currentPolicy.currentState.encapsulationPublicKey,
      externalAuthority: isDirectGroupAdmin(
        input.currentPolicy,
        input.signerUserId,
      )
        ? null
        : requireExternalAuthority(input.externalAuthority).currentHead,
      keyEpoch: input.currentPolicy.currentState.keyEpoch,
      keyFingerprint: input.currentPolicy.currentState.keyFingerprint,
      grants,
      memberEnvelopes: input.currentPolicy.currentMemberEnvelopes.envelopes,
      payloadCiphertext: input.currentPolicy.currentPayload.ciphertext,
      principalId: input.currentPolicy.currentState.principalId,
      projection: input.currentPolicy.currentProjection,
      signedAt: new Date().toISOString(),
      signerDeviceId: input.signerDeviceId,
      signerUserId: input.signerUserId,
      signingFingerprint: input.signingFingerprint,
      signingKeyPair: input.signingKeyPair,
    });
  });
}
