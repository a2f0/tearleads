import { isPlainObject } from "@tearleads/validators/isPlainObject";
import { referencedPrincipalKey } from "../access/accessEvent";
import type { KeyingCanonicalJson } from "../core/canonicalJsonTypes";
import {
  assertExactKeys,
  normalizeContainerGrantSubjectType,
  readHashString,
  readNullableHashString,
  readString,
  throwVerification,
} from "../core/shared";
import {
  normalizeReferencedUserDeviceHead,
  normalizeReferencedUserDeviceHeads,
  referencedUserDeviceKey,
} from "../userDeviceState/userDeviceHead";
import { normalizeContainerReciteAccessEventBody } from "./containerAccessReciteBody";
import { normalizeContainerRekeyAccessEventBody } from "./containerAccessRekeyBody";
import {
  assertReferencedPrincipalHeadsMatchDirectGrants,
  assertReferencedUserDeviceHeadsMatchDirectGrants,
  managedGrantReferenceKey,
  normalizeContainerAccessKeyState,
  normalizeContainerDirectGrant,
  normalizeContainerDirectGrants,
} from "./containerAccessState";
import {
  normalizeContainerAccessMetadata,
  normalizeContainerAccessStructural,
} from "./containerAccessStructure";
import type {
  ContainerAccessEventBody,
  ContainerCreateAccessEventBody,
  ContainerGrantAccessEventBody,
  ContainerMoveAccessEventBody,
  ContainerRevokeAccessEventBody,
} from "./containerAccessTypes";
import {
  normalizeContainerGrantPrincipalHead,
  normalizeContainerGrantPrincipalHeads,
} from "./containerGrantPrincipalHead";

function normalizeContainerCreateAccessEventBody(
  value: KeyingCanonicalJson,
): ContainerCreateAccessEventBody {
  const record = assertExactKeys(
    value,
    [
      "containerKeyEpochId",
      "containerKeyPublicKey",
      "directGrants",
      "eventType",
      "metadataDocumentId",
      "systemSlot",
      "parentContainerId",
      "parentManifestHash",
      "referencedPrincipalHeads",
      "referencedUserDeviceHeads",
    ],
    "container.create event body",
  );
  const directGrants = record.directGrants;
  const referencedPrincipalHeads = record.referencedPrincipalHeads;
  const referencedUserDeviceHeads = record.referencedUserDeviceHeads;

  if (!Array.isArray(directGrants)) {
    throwVerification(
      "invalid_shape",
      "container.create event body.directGrants must be an array",
    );
  }

  if (!Array.isArray(referencedPrincipalHeads)) {
    throwVerification(
      "invalid_shape",
      "container.create event body.referencedPrincipalHeads must be an array",
    );
  }

  if (!Array.isArray(referencedUserDeviceHeads)) {
    throwVerification(
      "invalid_shape",
      "container.create event body.referencedUserDeviceHeads must be an array",
    );
  }

  const structural = normalizeContainerAccessStructural({
    parentContainerId: record.parentContainerId,
    parentManifestHash: record.parentManifestHash,
  });
  const keyState = normalizeContainerAccessKeyState({
    containerKeyEpochId: record.containerKeyEpochId,
    containerKeyPublicKey: record.containerKeyPublicKey,
  });
  const metadata = normalizeContainerAccessMetadata({
    metadataDocumentId: record.metadataDocumentId,
    systemSlot: record.systemSlot,
  });
  const normalizedDirectGrants = normalizeContainerDirectGrants(directGrants);
  const normalizedReferencedPrincipalHeads =
    normalizeContainerGrantPrincipalHeads(referencedPrincipalHeads);
  const normalizedReferencedUserDeviceHeads =
    normalizeReferencedUserDeviceHeads(referencedUserDeviceHeads);

  assertReferencedPrincipalHeadsMatchDirectGrants({
    directGrants: normalizedDirectGrants,
    referencedPrincipalHeads: normalizedReferencedPrincipalHeads,
  });
  assertReferencedUserDeviceHeadsMatchDirectGrants({
    directGrants: normalizedDirectGrants,
    referencedUserDeviceHeads: normalizedReferencedUserDeviceHeads,
  });

  return {
    eventType: "container.create",
    ...structural,
    ...keyState,
    ...metadata,
    directGrants: normalizedDirectGrants,
    referencedPrincipalHeads: normalizedReferencedPrincipalHeads,
    referencedUserDeviceHeads: normalizedReferencedUserDeviceHeads,
  };
}

function normalizeContainerGrantAccessEventBody(
  value: KeyingCanonicalJson,
): ContainerGrantAccessEventBody {
  const record = assertExactKeys(
    value,
    [
      "containerKeyEpochId",
      "containerKeyPublicKey",
      "eventType",
      "grant",
      "referencedPrincipalHead",
      "referencedUserDeviceHead",
    ],
    "container.grant event body",
  );
  const grant = normalizeContainerDirectGrant(record.grant);
  const referencedPrincipalHead =
    record.referencedPrincipalHead === null
      ? null
      : normalizeContainerGrantPrincipalHead(record.referencedPrincipalHead);
  const referencedUserDeviceHead =
    record.referencedUserDeviceHead === null
      ? null
      : normalizeReferencedUserDeviceHead(record.referencedUserDeviceHead);
  const managedGrantKey = managedGrantReferenceKey(grant);

  if (managedGrantKey === null && referencedPrincipalHead !== null) {
    throwVerification(
      "missing_dependency",
      "container.grant user grants must not include a referenced principal head",
    );
  }

  if (
    managedGrantKey !== null &&
    (!referencedPrincipalHead ||
      referencedPrincipalKey(referencedPrincipalHead) !== managedGrantKey)
  ) {
    throwVerification(
      "missing_dependency",
      "container.grant managed-principal grants must include the matching referenced principal head",
    );
  }

  if (grant.subjectType !== "user" && referencedUserDeviceHead !== null) {
    throwVerification(
      "missing_dependency",
      "container.grant group grants must not include a referenced user device head",
    );
  }

  if (
    grant.subjectType === "user" &&
    (!referencedUserDeviceHead ||
      referencedUserDeviceKey(referencedUserDeviceHead) !== grant.subjectId)
  ) {
    throwVerification(
      "missing_dependency",
      "container.grant user grants must include the matching referenced user device head",
    );
  }

  return {
    eventType: "container.grant",
    ...normalizeContainerAccessKeyState({
      containerKeyEpochId: record.containerKeyEpochId,
      containerKeyPublicKey: record.containerKeyPublicKey,
    }),
    grant,
    referencedPrincipalHead,
    referencedUserDeviceHead,
  };
}

function normalizeContainerRevokeAccessEventBody(
  value: KeyingCanonicalJson,
): ContainerRevokeAccessEventBody {
  const record = assertExactKeys(
    value,
    [
      "containerKeyEpochId",
      "containerKeyPublicKey",
      "eventType",
      "keyringHash",
      "parentManifestHash",
      "predecessorBridgeHash",
      "referencedUserDeviceHeads",
      "subjectId",
      "subjectType",
    ],
    "container.revoke event body",
  );

  if (!Array.isArray(record.referencedUserDeviceHeads)) {
    throwVerification(
      "invalid_shape",
      "container.revoke event body.referencedUserDeviceHeads must be an array",
    );
  }

  return {
    eventType: "container.revoke",
    parentManifestHash: readNullableHashString(
      record,
      "parentManifestHash",
      "container.revoke event body",
    ),
    ...normalizeContainerAccessKeyState({
      containerKeyEpochId: record.containerKeyEpochId,
      containerKeyPublicKey: record.containerKeyPublicKey,
    }),
    keyringHash: readHashString(
      record,
      "keyringHash",
      "container.revoke event body",
    ),
    predecessorBridgeHash: readHashString(
      record,
      "predecessorBridgeHash",
      "container.revoke event body",
    ),
    referencedUserDeviceHeads: normalizeReferencedUserDeviceHeads(
      record.referencedUserDeviceHeads,
    ),
    subjectId: readString(record, "subjectId", "container.revoke event body"),
    subjectType: normalizeContainerGrantSubjectType(
      record.subjectType,
      "container.revoke event body",
    ),
  };
}

function normalizeContainerMoveAccessEventBody(
  value: KeyingCanonicalJson,
): ContainerMoveAccessEventBody {
  const record = assertExactKeys(
    value,
    [
      "containerKeyEpochId",
      "containerKeyPublicKey",
      "eventType",
      "keyringHash",
      "parentContainerId",
      "parentManifestHash",
      "predecessorBridgeHash",
      "referencedUserDeviceHeads",
    ],
    "container.move event body",
  );

  if (!Array.isArray(record.referencedUserDeviceHeads)) {
    throwVerification(
      "invalid_shape",
      "container.move event body.referencedUserDeviceHeads must be an array",
    );
  }

  return {
    eventType: "container.move",
    ...normalizeContainerAccessStructural({
      parentContainerId: record.parentContainerId,
      parentManifestHash: record.parentManifestHash,
    }),
    ...normalizeContainerAccessKeyState({
      containerKeyEpochId: record.containerKeyEpochId,
      containerKeyPublicKey: record.containerKeyPublicKey,
    }),
    keyringHash: readHashString(
      record,
      "keyringHash",
      "container.move event body",
    ),
    predecessorBridgeHash: readHashString(
      record,
      "predecessorBridgeHash",
      "container.move event body",
    ),
    referencedUserDeviceHeads: normalizeReferencedUserDeviceHeads(
      record.referencedUserDeviceHeads,
    ),
  };
}

export function normalizeContainerAccessEventBody(
  value: KeyingCanonicalJson,
): ContainerAccessEventBody {
  if (!isPlainObject(value)) {
    throwVerification(
      "invalid_shape",
      "container access event body must be a plain object",
    );
  }

  const eventType = readString(value, "eventType", "container access body");

  if (eventType === "container.create") {
    return normalizeContainerCreateAccessEventBody(value);
  }

  if (eventType === "container.grant") {
    return normalizeContainerGrantAccessEventBody(value);
  }

  if (eventType === "container.revoke") {
    return normalizeContainerRevokeAccessEventBody(value);
  }

  if (eventType === "container.rekey") {
    return normalizeContainerRekeyAccessEventBody(value);
  }

  if (eventType === "container.recite") {
    return normalizeContainerReciteAccessEventBody(value);
  }

  if (eventType === "container.move") {
    return normalizeContainerMoveAccessEventBody(value);
  }

  throwVerification(
    "invalid_domain",
    "container access event body eventType is unsupported",
  );
}
