import type {
  AccessManifest,
  AccessManifestCheckpoint,
  ContainerAccessManifestState,
  DocumentLinkSetManifestState,
  ReferencedPrincipalHead,
  ReferencedUserDeviceHead,
} from "@tearleads/crypto";
import { pickFields } from "./utils/pickFields";

export function projectionReferencedPrincipalHeadRecord<
  PrincipalHead extends ReferencedPrincipalHead,
>(principalHead: PrincipalHead) {
  return pickFields(principalHead, [
    "principalType",
    "principalId",
    "version",
    "keyEpoch",
    "stateHash",
    "keyFingerprint",
  ]);
}

export function projectionReferencedUserDeviceHeadRecord(
  userHead: ReferencedUserDeviceHead,
) {
  return pickFields(userHead, [
    "userId",
    "userDeviceStateHash",
    "userKeyEpoch",
    "keyFingerprint",
  ]);
}

export function containerAccessManifestStateRecord(
  state: ContainerAccessManifestState,
) {
  return {
    ...pickFields(state, [
      "systemSlot",
      "version",
      "containerId",
      "organizationId",
      "epoch",
      "previousManifestHash",
      "eventHash",
      "parentContainerId",
      "parentManifestHash",
      "metadataDocumentId",
      "containerKeyEpochId",
      "containerKeyPublicKey",
    ]),
    directGrants: state.directGrants.map((grant) =>
      pickFields(grant, ["accessLevel", "subjectId", "subjectType"]),
    ),
    referencedPrincipalHeads: state.referencedPrincipalHeads.map(
      projectionReferencedPrincipalHeadRecord,
    ),
    referencedUserDeviceHeads: state.referencedUserDeviceHeads.map(
      projectionReferencedUserDeviceHeadRecord,
    ),
  };
}

export function documentLinkSetStateRecord(
  state: DocumentLinkSetManifestState,
) {
  return {
    ...pickFields(state, [
      "version",
      "documentId",
      "organizationId",
      "epoch",
      "previousManifestHash",
      "eventHash",
    ]),
    linkedContainerIds: [...state.linkedContainerIds],
  };
}

export function accessManifestCheckpoint(input: {
  readonly manifest: AccessManifest;
  readonly manifestHash: string;
}): AccessManifestCheckpoint {
  return {
    ...pickFields(input.manifest, [
      "objectKind",
      "objectId",
      "organizationId",
      "epoch",
    ]),
    manifestHash: input.manifestHash,
  };
}
