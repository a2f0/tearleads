import type { AccessManifest } from "../access/accessManifestTypes";
import { principalHeadFromValue, required } from "../access/accessWire";
import type { containerKeyingClient } from "../core/containerKeyingClient";
import {
  normalizeContainerAccessLevel,
  normalizeContainerGrantSubjectType,
} from "../core/shared";
import type { ReferencedUserDeviceHead } from "../userDeviceState/userDeviceStateTypes";
import type {
  ContainerAccessEventBody,
  ContainerAccessManifest,
  ContainerAccessManifestState,
  ContainerDirectGrant,
  ContainerGrantPrincipalHead,
} from "./containerAccessTypes";

/*
 * What `@tearleads/core` answers the container access verifiers with, as the
 * values this package returns. Nothing here judges an artifact: each value is
 * what the core normalized.
 */

type Client = typeof containerKeyingClient;
/** A derived manifest as it crosses: `ContainerAccessManifestDerived`. */
export type DerivedValue = Extract<
  ReturnType<Client["deriveContainerAccessManifest"]>["outcome"],
  { case: "value" }
>["value"];
/** A body or a state as it crosses: `ContainerAccessValue`. */
export type AccessValue = NonNullable<DerivedValue["state"]>;

const GRANT = "container direct grant";

function grantFromValue(
  value: AccessValue["directGrants"][number],
): ContainerDirectGrant {
  return {
    accessLevel: normalizeContainerAccessLevel(value.accessLevel, GRANT),
    subjectId: value.subjectId,
    subjectType: normalizeContainerGrantSubjectType(value.subjectType, GRANT),
  };
}

function groupHeadFromValue(
  value: AccessValue["referencedPrincipalHeads"][number],
): ContainerGrantPrincipalHead {
  const { principalType, ...head } = principalHeadFromValue(value);
  if (principalType !== "group") {
    throw new Error("@tearleads/core answered with a head of no group");
  }
  return { ...head, principalType };
}

function userHeadFromValue(
  value: AccessValue["referencedUserDeviceHeads"][number],
): ReferencedUserDeviceHead {
  return {
    userId: value.userId,
    userDeviceStateHash: value.userDeviceStateHash,
    userKeyEpoch: value.userKeyEpoch,
    keyFingerprint: value.keyFingerprint,
  };
}

const keyOf = (value: AccessValue) => ({
  containerKeyEpochId: value.containerKeyEpochId ?? null,
  containerKeyPublicKey: value.containerKeyPublicKey ?? null,
});

const structuralOf = (value: AccessValue) => ({
  parentContainerId: value.parentContainerId ?? null,
  parentManifestHash: value.parentManifestHash ?? null,
});

const rotationOf = (value: AccessValue) => ({
  keyringHash: value.keyringHash,
  predecessorBridgeHash: value.predecessorBridgeHash,
});

const userHeadsOf = (value: AccessValue) =>
  value.referencedUserDeviceHeads.map(userHeadFromValue);
const groupHeadsOf = (value: AccessValue) =>
  value.referencedPrincipalHeads.map(groupHeadFromValue);

/** A container's state as the core normalized it. */
export function stateFromValue(
  value: AccessValue,
): ContainerAccessManifestState {
  return {
    version: 1,
    containerId: value.containerId,
    organizationId: value.organizationId,
    epoch: value.epoch,
    previousManifestHash: value.previousManifestHash ?? null,
    eventHash: value.eventHash,
    ...structuralOf(value),
    ...keyOf(value),
    systemSlot: value.systemSlot ?? null,
    metadataDocumentId: value.metadataDocumentId,
    directGrants: value.directGrants.map(grantFromValue),
    referencedPrincipalHeads: groupHeadsOf(value),
    referencedUserDeviceHeads: userHeadsOf(value),
  };
}

/** The access manifest a derived state commits to. */
export function manifestFromDerived(
  derived: DerivedValue,
): ContainerAccessManifest {
  const state = required(derived.state);
  const manifest: AccessManifest = {
    version: 1,
    objectKind: "container",
    objectId: state.containerId,
    organizationId: state.organizationId,
    epoch: state.epoch,
    previousManifestHash: state.previousManifestHash ?? null,
    eventHash: state.eventHash,
    structuralHash: derived.structuralHash,
    grantRoot: derived.grantRoot,
    referencedPrincipalHeads: [],
    referencedUserDeviceHeads: userHeadsOf(state),
    keyTargetHash: derived.keyTargetHash,
  };
  return {
    ...manifest,
    objectKind: "container",
    referencedPrincipalHeads: groupHeadsOf(state),
  };
}

/** A container access event body as the core normalized it. */
export function bodyFromValue(value: AccessValue): ContainerAccessEventBody {
  switch (value.eventType) {
    case "container.create":
      return {
        eventType: value.eventType,
        ...structuralOf(value),
        ...keyOf(value),
        systemSlot: value.systemSlot ?? null,
        metadataDocumentId: value.metadataDocumentId,
        directGrants: value.directGrants.map(grantFromValue),
        referencedPrincipalHeads: groupHeadsOf(value),
        referencedUserDeviceHeads: userHeadsOf(value),
      };
    case "container.grant":
      return {
        eventType: value.eventType,
        ...keyOf(value),
        grant: grantFromValue(required(value.directGrants[0])),
        referencedPrincipalHead: groupHeadsOf(value)[0] ?? null,
        referencedUserDeviceHead: userHeadsOf(value)[0] ?? null,
      };
    case "container.revoke":
      return {
        eventType: value.eventType,
        parentManifestHash: value.parentManifestHash ?? null,
        ...keyOf(value),
        ...rotationOf(value),
        referencedUserDeviceHeads: userHeadsOf(value),
        subjectId: value.subjectId,
        subjectType: normalizeContainerGrantSubjectType(
          value.subjectType,
          "container.revoke event body",
        ),
      };
    case "container.rekey":
      return {
        containerKeyPublicKey: required(value.containerKeyPublicKey),
        eventType: value.eventType,
        parentManifestHash: value.parentManifestHash ?? null,
        containerKeyEpochId: required(value.containerKeyEpochId),
        ...rotationOf(value),
        referencedPrincipalHeads: groupHeadsOf(value),
        referencedUserDeviceHeads: userHeadsOf(value),
      };
    case "container.recite": {
      const { containerKeyEpochId, containerKeyPublicKey } = keyOf(value);
      return {
        eventType: value.eventType,
        containerKeyPublicKey,
        containerKeyEpochId,
      };
    }
    case "container.move":
      return {
        eventType: value.eventType,
        ...structuralOf(value),
        ...keyOf(value),
        ...rotationOf(value),
        referencedUserDeviceHeads: userHeadsOf(value),
      };
    default:
      throw new Error("@tearleads/core answered with a body of no event type");
  }
}
