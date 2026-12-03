import { isPlainObject } from "@tearleads/validators/isPlainObject";
import { normalizeContainerKekWrappingPublicKey } from "../containerKek/containerKekWrapping";
import type { KeyingCanonicalJson } from "../core/canonicalJsonTypes";
import {
  assertExactKeys,
  readHashString,
  readNullableHashString,
  readString,
  throwVerification,
} from "../core/shared";
import { normalizeReferencedUserDeviceHeads } from "../userDeviceState/userDeviceHead";
import type { ContainerRekeyAccessEventBody } from "./containerAccessTypes";
import { normalizeContainerGrantPrincipalHeads } from "./containerGrantPrincipalHead";

export function normalizeContainerRekeyAccessEventBody(
  value: KeyingCanonicalJson,
): ContainerRekeyAccessEventBody {
  if (!isPlainObject(value)) {
    throwVerification(
      "invalid_shape",
      "container.rekey event body must be a plain object",
    );
  }
  const record = assertExactKeys(
    value,
    [
      "containerKeyEpochId",
      "containerKeyPublicKey",
      "eventType",
      "keyringHash",
      "parentManifestHash",
      "predecessorBridgeHash",
      "referencedPrincipalHeads",
      "referencedUserDeviceHeads",
    ],
    "container.rekey event body",
  );
  const referencedPrincipalHeads = record.referencedPrincipalHeads;
  const referencedUserDeviceHeads = record.referencedUserDeviceHeads;
  if (!Array.isArray(referencedPrincipalHeads)) {
    throwVerification(
      "invalid_shape",
      "container.rekey event body.referencedPrincipalHeads must be an array",
    );
  }
  if (!Array.isArray(referencedUserDeviceHeads)) {
    throwVerification(
      "invalid_shape",
      "container.rekey event body.referencedUserDeviceHeads must be an array",
    );
  }

  const containerKeyPublicKey = normalizeContainerKekWrappingPublicKey(
    record.containerKeyPublicKey,
  );
  if (containerKeyPublicKey === null)
    throwVerification("invalid_shape", "Container rekey requires a public key");
  return {
    containerKeyPublicKey,
    eventType: "container.rekey",
    parentManifestHash: readNullableHashString(
      record,
      "parentManifestHash",
      "container.rekey event body",
    ),
    containerKeyEpochId: readString(
      record,
      "containerKeyEpochId",
      "container.rekey event body",
    ),
    keyringHash: readHashString(
      record,
      "keyringHash",
      "container.rekey event body",
    ),
    predecessorBridgeHash: readHashString(
      record,
      "predecessorBridgeHash",
      "container.rekey event body",
    ),
    referencedPrincipalHeads: normalizeContainerGrantPrincipalHeads(
      referencedPrincipalHeads,
    ),
    referencedUserDeviceHeads: normalizeReferencedUserDeviceHeads(
      referencedUserDeviceHeads,
    ),
  };
}
