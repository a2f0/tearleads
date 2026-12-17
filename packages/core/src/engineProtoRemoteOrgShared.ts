import type { MessageInitShape } from "@bufbuild/protobuf";
import { toRequiredBigInt } from "./engineProtoDocumentShared";
import {
  decodeCanonicalBase64Bytes,
  encodePolicyJournalScope,
} from "./engineProtoOrgJournalMappers";
import {
  decodeSecretBytes,
  decodeSigningKeyPair,
} from "./engineProtoRemoteAuthShared";
import type { ProtoInit } from "./engineProtoRemoteMappers";
import {
  encodeCredentialBundleFields,
  encodeGroupPolicy,
} from "./engineProtoSyncMappers";
import type {
  EngineRemoteCurrentPrincipalSnapshotInput,
  EngineRemoteGroupCommitRematInput,
  EngineRemoteJournalSubmissionInput,
  EngineRemoteMemberEncryptionTargetInput,
  EngineRemoteOrgWorkflowInput,
  EngineRemotePolicyHistorySignerInput,
  EngineRemotePrincipalGrantEntryInput,
  EngineRemotePrincipalHeadRefInput,
  EngineRemotePrincipalMemberEnvelopeInput,
  EngineRemotePrincipalProjectionEntryInput,
  EngineRemotePrincipalSignerInput,
} from "./engineRemoteOrgWorkflowTypes";
import { IdentityPinProvenance } from "./generated/tearleads/engine/v1/org_pb";
import type {
  RemoteCurrentPrincipalSnapshotSchema,
  RemoteGroupCommitRematSchema,
  RemoteJournalSubmissionSchema,
  RemoteMemberEncryptionTargetSchema,
  RemoteOrgWorkflowRequestSchema,
  RemotePolicyHistorySignerSchema,
  RemotePrincipalGrantEntrySchema,
  RemotePrincipalHeadRefSchema,
  RemotePrincipalMemberEnvelopeSchema,
  RemotePrincipalProjectionEntrySchema,
  RemotePrincipalSignerSchema,
  RemoteRetirementPinSchema,
} from "./generated/tearleads/engine/v1/remote_types_pb";

export type OrgReqInit = ProtoInit<typeof RemoteOrgWorkflowRequestSchema>;

export const IDENTITY_PIN_PROVENANCE_MAP: ReadonlyMap<
  string,
  IdentityPinProvenance
> = new Map([
  ["observed", IdentityPinProvenance.OBSERVED],
  ["link", IdentityPinProvenance.LINK],
  ["self", IdentityPinProvenance.SELF],
]);

export function encodePrincipalSigner(
  signer: EngineRemotePrincipalSignerInput,
  secrets: Uint8Array[],
): MessageInitShape<typeof RemotePrincipalSignerSchema> {
  return {
    deviceId: signer.deviceId,
    ...decodeSigningKeyPair(
      signer.signingPublicKeyBase64,
      signer.signingSecretKeyBase64,
      "signer.",
      secrets,
    ),
    userId: signer.userId,
  };
}

export function encodePrincipalHeadRef(
  head: EngineRemotePrincipalHeadRefInput,
): MessageInitShape<typeof RemotePrincipalHeadRefSchema> {
  return {
    keyEpoch: toRequiredBigInt(head.keyEpoch, "head.keyEpoch", true),
    keyFingerprint: head.keyFingerprint,
    principalId: head.principalId,
    ...(head.principalType != null
      ? { principalType: head.principalType }
      : {}),
    stateHash: head.stateHash,
    version: toRequiredBigInt(head.version, "head.version", true),
  };
}

export function encodeProjectionEntry(
  entry: EngineRemotePrincipalProjectionEntryInput,
): MessageInitShape<typeof RemotePrincipalProjectionEntrySchema> {
  return {
    identityBundleFingerprint: entry.identityBundleFingerprint,
    role: entry.role,
    userId: entry.userId,
  };
}

export function encodeMemberTarget(
  target: EngineRemoteMemberEncryptionTargetInput,
): MessageInitShape<typeof RemoteMemberEncryptionTargetSchema> {
  return {
    publicKey: decodeCanonicalBase64Bytes(
      target.publicKeyBase64,
      "memberTarget.publicKeyBase64",
    ),
    userDeviceStateHash: target.userDeviceStateHash,
    userId: target.userId,
    userKeyEpoch: toRequiredBigInt(
      target.userKeyEpoch,
      "memberTarget.userKeyEpoch",
      true,
    ),
  };
}

export function encodeGrantList(
  grants: ReadonlyArray<EngineRemotePrincipalGrantEntryInput> | undefined,
): Array<MessageInitShape<typeof RemotePrincipalGrantEntrySchema>> {
  return (grants ?? []).map((g) => ({
    accessLevel: g.accessLevel,
    containerId: g.containerId,
  }));
}

export function encodeMemberEnvelopes(
  envelopes: ReadonlyArray<EngineRemotePrincipalMemberEnvelopeInput>,
): Array<MessageInitShape<typeof RemotePrincipalMemberEnvelopeSchema>> {
  return envelopes.map((e) => ({
    kemCipherText: e.kemCipherText,
    memberKeyFingerprint: e.memberKeyFingerprint,
    userDeviceStateHash: e.userDeviceStateHash,
    userId: e.userId,
    userKeyEpoch: toRequiredBigInt(
      e.userKeyEpoch,
      "memberEnvelopes.userKeyEpoch",
      true,
    ),
    wrappedKey: e.wrappedKey,
  }));
}

export function encodeCurrentSnapshot(
  cur: EngineRemoteCurrentPrincipalSnapshotInput,
): MessageInitShape<typeof RemoteCurrentPrincipalSnapshotSchema> {
  return {
    encapsulationPublicKey: cur.encapsulationPublicKey,
    grants: encodeGrantList(cur.grants),
    head: encodePrincipalHeadRef(cur.head),
    memberEnvelopes: encodeMemberEnvelopes(cur.memberEnvelopes),
    payloadCiphertext: cur.payloadCiphertext,
    projection: cur.projection.map(encodeProjectionEntry),
  };
}

export function encodeJournalSubmission(
  journal: EngineRemoteJournalSubmissionInput,
  secrets: Uint8Array[],
): MessageInitShape<typeof RemoteJournalSubmissionSchema> {
  return {
    groupId: journal.groupId,
    ...(journal.readModelCursor != null
      ? { readModelCursor: journal.readModelCursor }
      : {}),
    scope: encodePolicyJournalScope(journal.scope),
    ...decodeSigningKeyPair(
      journal.signingPublicKeyBase64,
      journal.signingSecretKeyBase64,
      "journal.",
      secrets,
    ),
  };
}

export function encodePolicySigners(
  signers: ReadonlyArray<EngineRemotePolicyHistorySignerInput> | undefined,
): Array<MessageInitShape<typeof RemotePolicyHistorySignerSchema>> {
  return (signers ?? []).map((s) => {
    const rawPub = s.signingPublicKeyBase64 ?? s.publicKeyBase64 ?? "";
    return {
      ...(s.signingKeyFingerprint != null
        ? { signingKeyFingerprint: s.signingKeyFingerprint }
        : {}),
      signingPublicKey: decodeCanonicalBase64Bytes(
        rawPub,
        "signers.signingPublicKeyBase64",
      ),
      userId: s.userId,
    };
  });
}

export function encodeRetirementPin(
  pin:
    | {
        readonly organizationId: string;
        readonly principalId: string;
        readonly policyStateHash: string;
      }
    | null
    | undefined,
): MessageInitShape<typeof RemoteRetirementPinSchema> | undefined {
  if (pin == null) return undefined;
  return {
    organizationId: pin.organizationId,
    policyStateHash: pin.policyStateHash,
    principalId: pin.principalId,
  };
}

export function encodeGroupCommitRemat(
  rem: EngineRemoteGroupCommitRematInput | undefined,
  secrets: Uint8Array[],
): MessageInitShape<typeof RemoteGroupCommitRematSchema> | undefined {
  if (rem == null) return undefined;
  const retirementPin = encodeRetirementPin(rem.retirementPin);
  return {
    ...encodeCredentialBundleFields(rem, secrets),
    groupGrants: encodeGrantList(rem.groupGrants),
    groupKeyRotated: rem.groupKeyRotated ?? false,
    memberGrants: encodeGrantList(rem.memberGrants),
    ...(rem.memberGroupId != null ? { memberGroupId: rem.memberGroupId } : {}),
    memberKeyRotated: rem.memberKeyRotated ?? false,
    ...(rem.preCommitGroupPolicy != null
      ? { preCommitGroupPolicy: encodeGroupPolicy(rem.preCommitGroupPolicy) }
      : {}),
    ...(retirementPin !== undefined ? { retirementPin } : {}),
    ...(rem.revokedContainerId != null
      ? { revokedContainerId: rem.revokedContainerId }
      : {}),
  };
}

function applyGroupAuthorCommon(
  req: OrgReqInit,
  input: {
    readonly containerMutations?: ReadonlyArray<
      Readonly<Record<string, unknown>>
    >;
    readonly externalAuthority?: EngineRemotePrincipalHeadRefInput | null;
    readonly organizationPolicy?: Readonly<Record<string, unknown>>;
    readonly signer?: EngineRemotePrincipalSignerInput;
  },
  secrets: Uint8Array[],
): void {
  if (input.externalAuthority != null) {
    req.externalAuthorityHead = encodePrincipalHeadRef(input.externalAuthority);
  }
  if (input.signer != null) {
    req.signer = encodePrincipalSigner(input.signer, secrets);
  }
  if (input.organizationPolicy != null) {
    req.organizationPolicyJson = JSON.stringify(input.organizationPolicy);
  }
  if (input.containerMutations != null) {
    req.hasContainerMutations = true;
    req.containerMutationsJson = input.containerMutations.map((m) =>
      JSON.stringify(m),
    );
  }
}

export function applyCreateGroupFields(
  req: OrgReqInit,
  input: Extract<
    EngineRemoteOrgWorkflowInput,
    { readonly operation: "createGroup" }
  >,
  secrets: Uint8Array[],
): void {
  req.journal = encodeJournalSubmission(input, secrets);
  if (input.request != null) {
    req.requestJson = JSON.stringify(input.request);
    return;
  }
  if (input.name != null) req.name = input.name;
  if (input.payloadCiphertext != null) {
    req.payloadCiphertext = input.payloadCiphertext;
  }
  if (input.initialProjection != null) {
    req.initialProjection = input.initialProjection.map(encodeProjectionEntry);
  }
  if (input.initialMemberTargets != null) {
    req.memberTargets = input.initialMemberTargets.map(encodeMemberTarget);
  }
  req.initialGrants = encodeGrantList(input.initialGrants);
  applyGroupAuthorCommon(req, input, secrets);
}

function applyAddMemberAuthorFields(
  req: OrgReqInit,
  input: Extract<
    EngineRemoteOrgWorkflowInput,
    { readonly operation: "addUserToGroup" }
  >,
  secrets: Uint8Array[],
): void {
  if (input.targetMember != null) {
    req.targetMember = encodeProjectionEntry(input.targetMember);
  }
  if (input.targetEncryption != null) {
    req.targetEncryption = encodeMemberTarget(input.targetEncryption);
  }
  if (input.currentMemberTargets != null) {
    req.memberTargets = input.currentMemberTargets.map(encodeMemberTarget);
  }
  if (input.signerEncryptionSecretKeyBase64 != null) {
    req.signerEncryptionSecretKey = decodeSecretBytes(
      input.signerEncryptionSecretKeyBase64,
      "signerEncryptionSecretKeyBase64",
      secrets,
    );
  }
}

export function applyGroupMembershipFields(
  req: OrgReqInit,
  input: Extract<
    EngineRemoteOrgWorkflowInput,
    { readonly operation: "addUserToGroup" | "removeUserFromGroup" }
  >,
  secrets: Uint8Array[],
): void {
  req.journal = encodeJournalSubmission(input, secrets);
  const remat = encodeGroupCommitRemat(input.rematerialize, secrets);
  if (remat !== undefined) req.rematerialize = remat;
  if (input.request != null) {
    req.requestJson = JSON.stringify(input.request);
    return;
  }
  if (input.current != null) req.current = encodeCurrentSnapshot(input.current);
  if (input.operation === "addUserToGroup") {
    applyAddMemberAuthorFields(req, input, secrets);
  } else {
    if (input.removedUserId != null) req.removedUserId = input.removedUserId;
    if (input.remainingMemberTargets != null) {
      req.memberTargets = input.remainingMemberTargets.map(encodeMemberTarget);
    }
  }
  applyGroupAuthorCommon(req, input, secrets);
}
