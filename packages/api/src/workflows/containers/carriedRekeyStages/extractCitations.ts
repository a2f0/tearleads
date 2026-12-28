import type {
  CarriedRekeyStageDeviceHeadRef,
  CarriedRekeyStagePolicyRef,
} from "@tearleads/api-shared/schema";
import type { CarriedRekeyStageChunkEntry } from "@tearleads/validators/request";
import { readProjectionAccessEvent } from "../../../keyingProjectionRecords";
import { isCanonicalLowercaseUuid } from "../../../utils/postgresSql";
import { ContainerMutationError } from "../mutations/errors";
import {
  readContainerKeyEpoch,
  userRecipientKeysFromRequest,
} from "../mutations/shared/containerKekRecords";
import { CarriedRekeyStageError } from "./errors";

export interface ExtractedStagedCarriedRekeyCitations {
  readonly expectedKeyEpochId: string;
  readonly expectedManifestHash: string;
  readonly expectedParentContainerId: string;
  readonly expectedParentKeyEpochId: string;
  readonly expectedParentManifestHash: string;
  readonly expectedPreviousManifestHash: string;
  readonly referencedDeviceHeads: readonly CarriedRekeyStageDeviceHeadRef[];
  readonly referencedPolicyRefs: readonly CarriedRekeyStagePolicyRef[];
}

function shapeError(message: string): CarriedRekeyStageError {
  return new CarriedRekeyStageError(message, 400);
}

function wrapMutationShapeError<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (error instanceof ContainerMutationError) {
      throw shapeError(error.message);
    }
    throw error;
  }
}

function deduplicatePolicyRefs(
  refs: CarriedRekeyStageChunkEntry["request"]["principalPolicyRefs"],
): CarriedRekeyStagePolicyRef[] {
  const unique = new Map<string, CarriedRekeyStagePolicyRef>();
  for (const ref of refs) {
    const key = `${ref.principalType}:${ref.principalId}:${ref.version}:${ref.stateHash}`;
    if (!unique.has(key)) {
      unique.set(key, {
        principalId: ref.principalId,
        principalType: ref.principalType,
        stateHash: ref.stateHash,
        version: ref.version,
      });
    }
  }
  return [...unique.values()];
}

function deduplicateDeviceHeads(
  request: CarriedRekeyStageChunkEntry["request"],
): CarriedRekeyStageDeviceHeadRef[] {
  const keys = wrapMutationShapeError(() =>
    userRecipientKeysFromRequest(request),
  );
  const unique = new Map<string, CarriedRekeyStageDeviceHeadRef>();
  for (const key of keys) {
    if (!isCanonicalLowercaseUuid(key.userId)) {
      throw shapeError(
        "Staged carried rekey userRecipientKeys userId is invalid",
      );
    }
    const mapKey = `${key.userId}:${key.userKeyEpoch}:${key.userDeviceStateHash}`;
    if (!unique.has(mapKey)) {
      unique.set(mapKey, {
        stateHash: key.userDeviceStateHash,
        userId: key.userId,
        version: key.userKeyEpoch,
      });
    }
  }
  return [...unique.values()];
}

interface ExtractedParentCitation {
  readonly expectedParentContainerId: string;
  readonly expectedParentKeyEpochId: string;
  readonly expectedParentManifestHash: string;
}

function extractParentCitation(input: {
  readonly containerId: string;
  readonly previousManifestHash: string;
  readonly request: CarriedRekeyStageChunkEntry["request"];
}): ExtractedParentCitation {
  const { containerId, previousManifestHash, request } = input;
  const parentKekRef = request.parentKekRef;
  if (!parentKekRef) {
    throw shapeError("Staged carried rekey requires parentKekRef");
  }
  if (!isCanonicalLowercaseUuid(parentKekRef.containerId)) {
    throw shapeError(
      "Staged carried rekey parentKekRef containerId is invalid",
    );
  }
  if (parentKekRef.containerId === containerId) {
    throw shapeError("Staged carried rekey cannot cite itself as parent");
  }

  const pathRefs = request.previousContainerPathRefs;
  if (!pathRefs || pathRefs.length < 2) {
    throw shapeError(
      "Staged carried rekey requires previousContainerPathRefs with a parent",
    );
  }
  const selfPathRef = pathRefs[pathRefs.length - 1];
  const parentPathRef = pathRefs[pathRefs.length - 2];
  if (
    !selfPathRef ||
    !parentPathRef ||
    selfPathRef.containerId !== containerId ||
    selfPathRef.manifestHash !== previousManifestHash
  ) {
    throw shapeError(
      "Staged carried rekey previousContainerPathRefs must end at previousManifestRef",
    );
  }
  if (parentPathRef.containerId !== parentKekRef.containerId) {
    throw shapeError(
      "Staged carried rekey parentKekRef does not match previousContainerPathRefs parent",
    );
  }

  return {
    expectedParentContainerId: parentKekRef.containerId,
    expectedParentKeyEpochId: parentKekRef.containerKeyEpochId,
    expectedParentManifestHash: parentPathRef.manifestHash,
  };
}

/**
 * Extracts lightweight staleness and parent-chain citations from a staged
 * carried descendant `container.rekey` request. Full signature and KEK
 * verification still runs under promotion locks inside `rekeyContainerOutcome`.
 */
export function extractStagedCarriedRekeyCitations(input: {
  readonly entry: CarriedRekeyStageChunkEntry;
  readonly ownerUserId: string;
  readonly stageOrganizationId: string;
}): ExtractedStagedCarriedRekeyCitations {
  const { entry, ownerUserId, stageOrganizationId } = input;
  const { containerId, request } = entry;
  const event = readProjectionAccessEvent(
    request.event,
    "Staged carried rekey event",
    shapeError,
  );
  if (
    event.objectKind !== "container" ||
    event.eventType !== "container.rekey"
  ) {
    throw shapeError(
      "Staged carried rekey entry must be a container.rekey event",
    );
  }
  if (event.objectId !== containerId) {
    throw shapeError("Staged carried rekey containerId does not match event");
  }
  if (event.organizationId !== stageOrganizationId) {
    throw shapeError(
      "Staged carried rekey organization does not match stage organization",
    );
  }
  if (event.signerUserId !== ownerUserId) {
    throw new CarriedRekeyStageError(
      "Staged carried rekey signer does not match authenticated user",
      403,
    );
  }

  const previousManifestRef = request.previousManifestRef;
  if (!previousManifestRef || previousManifestRef.containerId !== containerId) {
    throw shapeError(
      "Staged carried rekey requires previousManifestRef for its container",
    );
  }

  const keyEpoch = wrapMutationShapeError(() =>
    readContainerKeyEpoch(request.keyEpoch, "keyEpoch"),
  );
  if (keyEpoch.containerId !== containerId) {
    throw shapeError("Staged carried rekey keyEpoch containerId mismatch");
  }

  const parentCitation = extractParentCitation({
    containerId,
    previousManifestHash: previousManifestRef.manifestHash,
    request,
  });

  return {
    expectedKeyEpochId: keyEpoch.id,
    expectedManifestHash: request.expectedManifestHash,
    expectedParentContainerId: parentCitation.expectedParentContainerId,
    expectedParentKeyEpochId: parentCitation.expectedParentKeyEpochId,
    expectedParentManifestHash: parentCitation.expectedParentManifestHash,
    expectedPreviousManifestHash: previousManifestRef.manifestHash,
    referencedDeviceHeads: deduplicateDeviceHeads(request),
    referencedPolicyRefs: deduplicatePolicyRefs(request.principalPolicyRefs),
  };
}
