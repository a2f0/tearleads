import type { EngineClient } from "@tearleads/client-sdk";
import {
  encryptGroupMetadata,
  type GroupMetadataKey,
  generateKemSeedAndKeyPair,
  type PrincipalContainerGrant,
  toFingerprint,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import type {
  PrincipalMemberEnvelopeRequest,
  PrincipalProjectionMemberRequest,
  PutPrincipalPolicyRequest,
} from "@tearleads/validators/request";
import type { PrincipalPolicyBundleResponse } from "@tearleads/validators/response";
import {
  type EngineResolvedUserTarget,
  hasForbiddenGroupNameCharacter,
} from "../../providers/engine/enginePolicyResolution";
import {
  buildEngineOrgDirectorySuccessor,
  buildRematGroupPolicyRef,
  type EngineGroupHead,
  type EnginePolicySigner,
  hasStaleEnvelopeEpoch,
  policyHeadFromBundle,
  policyHeadFromRequest,
  removeDescriptorGroupHead,
  replaceDescriptorGroupHead,
  signEnginePolicyRequest,
  tryRewrapPrincipalEnvelopesViaEngine,
  tryUnwrapExistingPrincipalSecret,
  unwrapGroupSecretKeysByEpochId,
  wrapPrincipalSecretForTargets,
} from "../../providers/engine/enginePrincipalPolicySigning";

export {
  buildEngineOrgDirectorySuccessor,
  buildRematGroupPolicyRef,
  type EngineGroupHead,
  type EnginePolicySigner,
  policyHeadFromBundle,
  policyHeadFromRequest,
  removeDescriptorGroupHead,
  replaceDescriptorGroupHead,
  unwrapGroupSecretKeysByEpochId,
};

export async function buildEngineInitialGroupPolicy(input: {
  readonly externalAuthority: EngineGroupHead;
  readonly groupId: string;
  readonly metadataKey: GroupMetadataKey;
  readonly name: string;
  readonly signer: EnginePolicySigner;
}): Promise<PutPrincipalPolicyRequest> {
  const trimmed = input.name.trim();
  if (trimmed.length === 0 || hasForbiddenGroupNameCharacter(trimmed)) {
    throw new Error(
      "Group names must be non-empty and contain no control, format, or surrogate characters",
    );
  }
  const payloadCiphertext = await encryptGroupMetadata({
    groupId: input.groupId,
    key: input.metadataKey,
    name: trimmed,
  });
  const kem = generateKemSeedAndKeyPair();
  return signEnginePolicyRequest({
    encapsulationPublicKey: bytesToBase64(kem.publicKey),
    externalAuthority: input.externalAuthority,
    grants: [],
    keyEpoch: 1,
    keyFingerprint: await toFingerprint(kem.publicKey),
    memberEnvelopes: [],
    payloadCiphertext,
    prevStateHash: null,
    principalId: input.groupId,
    principalType: "group",
    projection: [],
    signer: input.signer,
  });
}

export async function buildEngineAddGroupMemberPolicy(input: {
  readonly client?: EngineClient | undefined;
  readonly current: PrincipalPolicyBundleResponse;
  readonly currentTargets: ReadonlyArray<EngineResolvedUserTarget>;
  readonly externalAuthority: EngineGroupHead | null;
  readonly isAdminsGroup: boolean;
  readonly signer: EnginePolicySigner;
  readonly target: EngineResolvedUserTarget;
  readonly unwrapSecretKeys: ReadonlyArray<Uint8Array>;
}): Promise<{
  readonly keyRotated: boolean;
  readonly request: PutPrincipalPolicyRequest;
}> {
  if (
    input.current.currentProjection.some(
      (m) => m.userId === input.target.userId,
    )
  ) {
    throw new Error("User is already a member of this group");
  }
  const nextProjection: PrincipalProjectionMemberRequest[] = [
    ...input.current.currentProjection,
    {
      identityBundleFingerprint: input.target.identityBundleFingerprint,
      role: input.isAdminsGroup ? "admin" : "member",
      userId: input.target.userId,
    },
  ];
  const isDirectAdmin = input.current.currentProjection.some(
    (m) => m.userId === input.signer.userId && m.role === "admin",
  );
  const existingEnvs = input.current.currentMemberEnvelopes.envelopes;
  const epochsFresh = !hasStaleEnvelopeEpoch(
    existingEnvs,
    input.currentTargets,
  );
  let addedEnv: PrincipalMemberEnvelopeRequest[] | null = null;
  if (isDirectAdmin && epochsFresh) {
    const unwrappedSecret = await tryUnwrapExistingPrincipalSecret(
      input.current,
      input.unwrapSecretKeys,
    );
    if (unwrappedSecret) {
      addedEnv = await wrapPrincipalSecretForTargets(unwrappedSecret, [
        input.target,
      ]);
    } else if (input.client) {
      addedEnv = await tryRewrapPrincipalEnvelopesViaEngine({
        bundle: input.current,
        client: input.client,
        targets: [input.target],
      });
    }
  }

  if (addedEnv) {
    const memberEnvelopes = [
      ...existingEnvs.filter((e) => e.userId !== input.target.userId),
      ...addedEnv,
    ].sort((a, b) => (a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0));
    const request = await signEnginePolicyRequest({
      currentVersion: input.current.currentState.version,
      encapsulationPublicKey: input.current.currentState.encapsulationPublicKey,
      externalAuthority: null,
      grants: input.current.currentGrants,
      keyEpoch: input.current.currentState.keyEpoch,
      keyFingerprint: input.current.currentState.keyFingerprint,
      memberEnvelopes,
      payloadCiphertext: input.current.currentPayload.ciphertext,
      prevStateHash: input.current.currentState.stateHash,
      principalId: input.current.currentState.principalId,
      principalType: "group",
      projection: nextProjection,
      signer: input.signer,
    });
    return { keyRotated: false, request };
  }

  const kem = generateKemSeedAndKeyPair();
  const memberEnvelopes = await wrapPrincipalSecretForTargets(kem.secretKey, [
    ...input.currentTargets,
    input.target,
  ]);
  const request = await signEnginePolicyRequest({
    currentVersion: input.current.currentState.version,
    encapsulationPublicKey: bytesToBase64(kem.publicKey),
    externalAuthority: isDirectAdmin ? null : input.externalAuthority,
    grants: input.current.currentGrants,
    keyEpoch: input.current.currentState.keyEpoch + 1,
    keyFingerprint: await toFingerprint(kem.publicKey),
    memberEnvelopes,
    payloadCiphertext: input.current.currentPayload.ciphertext,
    prevStateHash: input.current.currentState.stateHash,
    principalId: input.current.currentState.principalId,
    principalType: "group",
    projection: nextProjection,
    signer: input.signer,
  });
  return { keyRotated: true, request };
}

export async function buildEngineRotatedGroupPolicy(input: {
  readonly current: PrincipalPolicyBundleResponse;
  readonly externalAuthority: EngineGroupHead | null;
  readonly nextGrants: ReadonlyArray<PrincipalContainerGrant>;
  readonly nextProjection: ReadonlyArray<PrincipalProjectionMemberRequest>;
  readonly nextTargets: ReadonlyArray<EngineResolvedUserTarget>;
  readonly signer: EnginePolicySigner;
}): Promise<PutPrincipalPolicyRequest> {
  const isDirectAdmin = input.current.currentProjection.some(
    (m) => m.userId === input.signer.userId && m.role === "admin",
  );
  const kem = generateKemSeedAndKeyPair();
  const memberEnvelopes = await wrapPrincipalSecretForTargets(
    kem.secretKey,
    input.nextTargets,
  );
  return signEnginePolicyRequest({
    currentVersion: input.current.currentState.version,
    encapsulationPublicKey: bytesToBase64(kem.publicKey),
    externalAuthority: isDirectAdmin ? null : input.externalAuthority,
    grants: input.nextGrants,
    keyEpoch: input.current.currentState.keyEpoch + 1,
    keyFingerprint: await toFingerprint(kem.publicKey),
    memberEnvelopes,
    payloadCiphertext: input.current.currentPayload.ciphertext,
    prevStateHash: input.current.currentState.stateHash,
    principalId: input.current.currentState.principalId,
    principalType: "group",
    projection: input.nextProjection,
    signer: input.signer,
  });
}
