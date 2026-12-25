import type { MessageInitShape } from "@bufbuild/protobuf";
import { encodePolicyJournalScope } from "./engineProtoOrgJournalMappers";
import { decodeSigningKeyPair } from "./engineProtoRemoteAuthShared";
import {
  assertNeverOperation,
  type ProtoInit,
} from "./engineProtoRemoteMappers";
import { encodeAuthorCredentials } from "./engineProtoSyncMappers";
import type {
  EngineRemoteGroupCommitBaseInput,
  EngineRemoteGroupCommitChange,
  EngineRemotePrincipalSignerInput,
} from "./engineRemoteOrgWorkflowTypes";
import { IdentityPinProvenance } from "./generated/tearleads/engine/v1/org_pb";
import type {
  RemoteGroupCommitSchema,
  RemoteOrgWorkflowRequestSchema,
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

type GroupCommitInput = EngineRemoteGroupCommitBaseInput &
  EngineRemoteGroupCommitChange;

function encodeGroupCommitChange(
  change: EngineRemoteGroupCommitChange,
): ProtoInit<typeof RemoteGroupCommitSchema> {
  switch (change.operation) {
    case "createGroup":
      return { name: change.name };
    case "deleteGroup":
      return {};
    case "addUserToGroup":
    case "removeUserFromGroup":
      return {
        chosenGroupName: change.chosenGroupName,
        userId: change.userId,
      };
    case "setGrant":
      return {
        accessLevel: change.accessLevel,
        chosenGroupName: change.chosenGroupName,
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
  return {
    author: encodeAuthorCredentials(input.author, secrets),
    ...encodeGroupCommitChange(input),
    groupId: input.groupId,
    ...(input.readModelCursor != null
      ? { readModelCursor: input.readModelCursor }
      : {}),
    scope: encodePolicyJournalScope(input.scope),
  };
}
