import type { MessageInitShape } from "@bufbuild/protobuf";
import { toRequiredBigInt } from "./engineProtoDocumentShared";
import {
  decodeCanonicalBase64Bytes,
  encodePolicyJournalScope,
} from "./engineProtoOrgJournalMappers";
import { decodeSigningKeyPair } from "./engineProtoRemoteAuthShared";
import {
  assertNeverOperation,
  type ProtoInit,
} from "./engineProtoRemoteMappers";
import { encodeCredentialBundleFields } from "./engineProtoSyncMappers";
import type {
  EngineRemoteGroupCommitBaseInput,
  EngineRemoteGroupCommitChange,
  EngineRemotePolicyHistorySignerInput,
  EngineRemotePrincipalHeadRefInput,
  EngineRemotePrincipalSignerInput,
} from "./engineRemoteOrgWorkflowTypes";
import { IdentityPinProvenance } from "./generated/tearleads/engine/v1/org_pb";
import type {
  RemoteGroupCommitSchema,
  RemoteOrgWorkflowRequestSchema,
  RemotePolicyHistorySignerSchema,
  RemotePrincipalHeadRefSchema,
  RemotePrincipalSignerSchema,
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

type GroupCommitInput = EngineRemoteGroupCommitBaseInput &
  EngineRemoteGroupCommitChange;

function encodeChosenGroupName({
  chosenGroupName,
}: {
  readonly chosenGroupName?: string;
}) {
  return chosenGroupName !== undefined ? { chosenGroupName } : {};
}

function encodeGroupCommitChange(
  change: EngineRemoteGroupCommitChange,
): ProtoInit<typeof RemoteGroupCommitSchema> {
  switch (change.operation) {
    case "createGroup":
      return {
        metadataProjectionJson: JSON.stringify(change.metadataProjection),
        name: change.name,
      };
    case "deleteGroup":
      return {};
    case "addUserToGroup":
      return {
        identityBundleFingerprint: change.identityBundleFingerprint,
        userId: change.userId,
      };
    case "removeUserFromGroup":
      return { ...encodeChosenGroupName(change), userId: change.userId };
    case "setGrant":
      return {
        accessLevel: change.accessLevel,
        ...encodeChosenGroupName(change),
        containerId: change.containerId,
      };
    case "revokeGrant":
      return { containerId: change.containerId };
    default:
      return assertNeverOperation("group commit operation", change);
  }
}

export function encodeGroupCommit(
  input: GroupCommitInput,
  secrets: Uint8Array[],
): ProtoInit<typeof RemoteGroupCommitSchema> {
  const { author, callerKeys, signerPublicKeys, userTargets } =
    encodeCredentialBundleFields(input, secrets);
  return {
    author,
    ...(callerKeys !== undefined ? { callerKeys } : {}),
    ...encodeGroupCommitChange(input),
    groupId: input.groupId,
    ...(input.organizationStateHash !== undefined
      ? { organizationStateHash: input.organizationStateHash }
      : {}),
    ...(input.readModelCursor != null
      ? { readModelCursor: input.readModelCursor }
      : {}),
    scope: encodePolicyJournalScope(input.scope),
    signerPublicKeys,
    userTargets,
  };
}
