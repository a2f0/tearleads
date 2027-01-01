import { expect, test } from "bun:test";
import type {
  AccessManifest,
  ContainerAccessManifestState,
  ContainerDirectGrant,
  ContainerGrantPrincipalHead,
  DocumentLinkSetManifestState,
  ReferencedUserDeviceHead,
} from "@tearleads/crypto";
import { containerWrappingPublicKeyForTest } from "@tearleads/crypto/container-wrapping-test-fixtures";
import {
  accessManifestCheckpoint,
  containerAccessManifestStateRecord,
  documentLinkSetStateRecord,
} from "./keyingProjectionManifestRecords";

/** `value` with a field that no record keeps. */
function extended<Value extends object>(value: Value): Value {
  return { ...value, ignored: "extension" };
}

test("projects the canonical container manifest state field set", () => {
  const directGrant: ContainerDirectGrant = {
    accessLevel: "admin",
    subjectId: "subject-id",
    subjectType: "user",
  };
  const principalHead: ContainerGrantPrincipalHead = {
    principalType: "group",
    principalId: "principal-id",
    version: 3,
    keyEpoch: 4,
    stateHash: "state-hash",
    keyFingerprint: "key-fingerprint",
  };
  const userDeviceHead: ReferencedUserDeviceHead = {
    userId: "subject-id",
    userDeviceStateHash: "device-state-hash",
    userKeyEpoch: 2,
    keyFingerprint: "user-key-fingerprint",
  };
  const state: ContainerAccessManifestState = {
    containerKeyPublicKey: containerWrappingPublicKeyForTest(
      "container-key-epoch-id",
    ),
    systemSlot: null,
    version: 1,
    containerId: "container-id",
    organizationId: "organization-id",
    epoch: 2,
    previousManifestHash: "previous-hash",
    eventHash: "event-hash",
    parentContainerId: "parent-id",
    parentManifestHash: "parent-hash",
    metadataDocumentId: "metadata-document-id",
    containerKeyEpochId: "container-key-epoch-id",
    directGrants: [directGrant],
    referencedPrincipalHeads: [principalHead],
    referencedUserDeviceHeads: [userDeviceHead],
  };

  expect(
    containerAccessManifestStateRecord(
      extended({
        ...state,
        directGrants: [extended(directGrant)],
        referencedPrincipalHeads: [extended(principalHead)],
        referencedUserDeviceHeads: [extended(userDeviceHead)],
      }),
    ),
  ).toEqual(state);
});

test("projects canonical document state and checkpoint field sets", () => {
  const state: DocumentLinkSetManifestState = {
    version: 1,
    documentId: "document-id",
    organizationId: "organization-id",
    epoch: 5,
    previousManifestHash: null,
    eventHash: "event-hash",
    linkedContainerIds: ["container-a", "container-b"],
  };
  const { documentId: objectId, linkedContainerIds: _, ...shared } = state;
  const manifest = {
    ...shared,
    objectKind: "document",
    objectId,
    structuralHash: "structural-hash",
    grantRoot: "grant-root",
    referencedPrincipalHeads: [],
    referencedUserDeviceHeads: [],
    keyTargetHash: "key-target-hash",
  } satisfies AccessManifest;

  expect(documentLinkSetStateRecord(extended(state))).toEqual(state);
  expect(
    accessManifestCheckpoint({ manifest, manifestHash: "manifest-hash" }),
  ).toEqual({
    objectKind: "document",
    objectId: "document-id",
    organizationId: "organization-id",
    epoch: 5,
    manifestHash: "manifest-hash",
  });
});
