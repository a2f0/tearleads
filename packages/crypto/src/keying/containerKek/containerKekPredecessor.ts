import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import { decryptWithDek, encryptWithDek } from "../../primitives/symmetric";
import { serializeKeyingCanonicalJson } from "../core/canonical";
import { containerKeyingClient } from "../core/containerKeyingClient";
import { digestHex } from "../core/coreKeying";
import { throwVerification } from "../core/shared";
import { isContainerKekMaterialId } from "./containerKekMaterial";
import { bridgeArtifact, checkSealedArtifact } from "./containerKekSealedWire";
import {
  CONTAINER_KEK_PREDECESSOR_WRAP_SUITE,
  type ContainerKekPredecessorBridge,
} from "./containerKekTypes";
import { acceptedText, answerRecord, readOnce } from "./containerKekWire";

/*
 * A predecessor bridge is normalized and hashed by `@tearleads/core`
 * (`keying/container/kek/bridge.rs`). Creating and unwrapping one take the
 * container's keys, which stay here.
 */

const TEXT_ENCODER = new TextEncoder();

function sameKeyMaterial(left: Uint8Array, right: Uint8Array): boolean {
  return (
    left.byteLength === right.byteLength &&
    left.every((value, index) => value === right[index])
  );
}

function bridgeAdditionalData(input: {
  containerId: string;
  predecessorContainerKeyEpochId: string;
  successorContainerKeyEpochId: string;
}): Uint8Array<ArrayBuffer> {
  return TEXT_ENCODER.encode(
    serializeKeyingCanonicalJson({
      domain: "tearleads.container-kek-predecessor-bridge.aad",
      payload: {
        version: 1,
        wrappingSuite: CONTAINER_KEK_PREDECESSOR_WRAP_SUITE,
        containerId: input.containerId,
        predecessorContainerKeyEpochId: input.predecessorContainerKeyEpochId,
        successorContainerKeyEpochId: input.successorContainerKeyEpochId,
      },
    }),
  );
}

/**
 * What a bridge about to be created binds, checked before any key is used:
 * the creator has no bridge yet for the core to read, and refuses an empty
 * container id in words of its own.
 */
function assertBridgeMetadata(input: {
  containerId: string;
  predecessorContainerKeyEpochId: string;
  successorContainerKeyEpochId: string;
}): void {
  if (input.containerId.length === 0) {
    throwVerification(
      "invalid_shape",
      "container KEK predecessor bridge container id must not be empty",
    );
  }
  if (
    !isContainerKekMaterialId(input.predecessorContainerKeyEpochId) ||
    !isContainerKekMaterialId(input.successorContainerKeyEpochId)
  ) {
    throwVerification(
      "invalid_shape",
      "container KEK predecessor bridge epoch ids must commit to key material",
    );
  }
  if (
    input.predecessorContainerKeyEpochId === input.successorContainerKeyEpochId
  ) {
    throwVerification(
      "key_epoch_reuse",
      "container KEK predecessor bridge must connect distinct epochs",
    );
  }
}

/**
 * The bridge the core accepted, as it normalizes one: the fields of the
 * bridge as it was read to cross, which are the values the core read.
 */
export function normalizeContainerKekPredecessorBridge(
  value: unknown,
): ContainerKekPredecessorBridge {
  const { value: read } = readOnce(value);
  checkSealedArtifact({
    case: "predecessorBridge",
    value: bridgeArtifact(read),
  });
  const {
    containerId,
    iv,
    predecessorContainerKeyEpochId,
    successorContainerKeyEpochId,
    wrappedKey,
  } = answerRecord(read);
  return {
    version: 1,
    wrappingSuite: CONTAINER_KEK_PREDECESSOR_WRAP_SUITE,
    containerId: acceptedText(containerId),
    predecessorContainerKeyEpochId: acceptedText(
      predecessorContainerKeyEpochId,
    ),
    successorContainerKeyEpochId: acceptedText(successorContainerKeyEpochId),
    iv: acceptedText(iv),
    wrappedKey: acceptedText(wrappedKey),
  };
}

export async function computeContainerKekPredecessorBridgeHash(
  value: unknown,
): Promise<string> {
  const { outcome } = containerKeyingClient.containerKekPartHash({
    part: { case: "predecessorBridge", value: bridgeArtifact(value) },
  });
  return digestHex(outcome);
}

export async function createContainerKekPredecessorBridge(input: {
  containerId: string;
  predecessorContainerKey: Uint8Array;
  predecessorContainerKeyEpochId: string;
  successorContainerKey: Uint8Array;
  successorContainerKeyEpochId: string;
}): Promise<ContainerKekPredecessorBridge> {
  if (
    input.predecessorContainerKey.byteLength !== 32 ||
    input.successorContainerKey.byteLength !== 32
  ) {
    throwVerification(
      "invalid_shape",
      "container KEK predecessor bridge keys must be 32 bytes",
    );
  }
  if (
    sameKeyMaterial(input.predecessorContainerKey, input.successorContainerKey)
  ) {
    throwVerification(
      "key_epoch_reuse",
      "container KEK predecessor bridge must use distinct key material",
    );
  }
  const metadata = {
    version: 1,
    wrappingSuite: CONTAINER_KEK_PREDECESSOR_WRAP_SUITE,
    containerId: input.containerId,
    predecessorContainerKeyEpochId: input.predecessorContainerKeyEpochId,
    successorContainerKeyEpochId: input.successorContainerKeyEpochId,
  } as const;
  assertBridgeMetadata(metadata);
  const encrypted = await encryptWithDek(
    input.predecessorContainerKey,
    input.successorContainerKey,
    bridgeAdditionalData(metadata),
  );
  const roundTripped = await decryptWithDek(
    encrypted,
    input.successorContainerKey,
    bridgeAdditionalData(metadata),
  );
  if (!sameKeyMaterial(roundTripped, input.predecessorContainerKey)) {
    throwVerification(
      "hash_mismatch",
      "container KEK predecessor bridge failed local round-trip verification",
    );
  }
  return {
    ...metadata,
    iv: bytesToBase64(encrypted.iv),
    wrappedKey: bytesToBase64(encrypted.ciphertext),
  };
}

export async function unwrapContainerKekPredecessorBridge(input: {
  bridge: ContainerKekPredecessorBridge;
  successorContainerKey: Uint8Array;
}): Promise<Uint8Array> {
  const bridge = normalizeContainerKekPredecessorBridge(input.bridge);
  const predecessorKey = await decryptWithDek(
    {
      iv: base64ToBytes(bridge.iv),
      ciphertext: base64ToBytes(bridge.wrappedKey),
    },
    input.successorContainerKey,
    bridgeAdditionalData(bridge),
  );
  if (predecessorKey.byteLength !== 32) {
    throwVerification(
      "invalid_shape",
      "container KEK predecessor bridge plaintext must be 32 bytes",
    );
  }
  return predecessorKey;
}
