import { bytesToBase64 } from "@tearleads/encoding";
import { sameBytes } from "../../primitives/sameBytes";
import {
  AES_256_KEY_BYTES,
  decryptWithDek,
  encryptWithDek,
} from "../../primitives/symmetric";
import { encodeArtifactJson } from "../core/artifactJson";
import { keyingDomainBytes } from "../core/canonical";
import { digestHex } from "../core/coreKeying";
import { throwCoreRefusal } from "../core/coreRefusal";
import { assertDistinctBridgeKeys } from "../core/distinctKeys";
import { documentKeyingClient } from "../core/documentKeyingClient";
import { throwVerification } from "../core/shared";
import {
  assertDocumentContentKeyMatchesCommitment,
  openDocumentContentKeyArtifact,
  withDocumentContentKeyArtifactSealKey,
} from "./documentContentKeyCommitment";
import {
  DOCUMENT_CONTENT_KEY_PREDECESSOR_WRAP_SUITE,
  type DocumentContentKeyPredecessorBridge,
} from "./documentContentKeyTypes";
import {
  BRIDGE_BOUND,
  type BridgeView,
  bridgeFromView,
  outcomeValue,
} from "./documentContentKeyWire";

const LABEL = "document content-key predecessor bridge";

/*
 * A bridge is normalized and hashed by `@tearleads/core`
 * (`keying/document/content_key_bridge.rs`), which also holds a bridge about
 * to be created to its epochs and commitments. Wrapping and unwrapping take
 * the document's content keys, which stay here.
 */

/** The two epochs a bridge joins, and the commitment of each one's key. */
interface BridgeBinding {
  readonly documentId: string;
  readonly predecessorEpoch: number;
  readonly predecessorCommitment: string;
  readonly successorEpoch: number;
  readonly successorCommitment: string;
}

function bridgeBinding(input: BridgeBinding) {
  return {
    documentId: input.documentId,
    predecessorEpoch: input.predecessorEpoch,
    predecessorCommitment: input.predecessorCommitment,
    successorEpoch: input.successorEpoch,
    successorCommitment: input.successorCommitment,
  };
}

function bridgeMetadata(input: BridgeBinding) {
  return {
    version: 1,
    wrappingSuite: DOCUMENT_CONTENT_KEY_PREDECESSOR_WRAP_SUITE,
    ...bridgeBinding(input),
  } as const;
}

function bridgeAdditionalData(input: BridgeBinding): Uint8Array<ArrayBuffer> {
  return keyingDomainBytes(
    "tearleads.document-content-key-predecessor-bridge.aad",
    bridgeMetadata(input),
  );
}

/**
 * Holds a bridge about to be created to consecutive epochs of one document
 * under distinct commitments.
 */
function assertBridgeEpochsAndCommitments(input: BridgeBinding): void {
  const { refusal } =
    documentKeyingClient.checkDocumentContentKeyPredecessorBridgeBinding({
      binding: encodeArtifactJson(bridgeBinding(input), BRIDGE_BOUND),
    });
  if (refusal !== undefined) {
    throwCoreRefusal(refusal);
  }
}

export function normalizeDocumentContentKeyPredecessorBridge(
  value: unknown,
): DocumentContentKeyPredecessorBridge {
  const { outcome } =
    documentKeyingClient.normalizeDocumentContentKeyPredecessorBridge({
      bridge: encodeArtifactJson(value, BRIDGE_BOUND),
    });
  return bridgeFromView(outcomeValue<BridgeView>(outcome));
}

export async function computeDocumentContentKeyPredecessorBridgeHash(
  value: unknown,
): Promise<string> {
  const { outcome } =
    documentKeyingClient.documentContentKeyPredecessorBridgeHash({
      bridge: encodeArtifactJson(value, BRIDGE_BOUND),
    });
  return digestHex(outcome);
}

/**
 * Seal a document's predecessor DEK under its successor DEK, binding both
 * epochs and their stored commitments in AES-GCM AAD and round-trip verifying
 * before returning.
 */
export async function createDocumentContentKeyPredecessorBridge(input: {
  readonly documentId: string;
  readonly predecessorContentKey: Uint8Array;
  readonly predecessorEpoch: number;
  readonly predecessorCommitment: string;
  readonly successorContentKey: Uint8Array;
  readonly successorEpoch: number;
  readonly successorCommitment: string;
}): Promise<DocumentContentKeyPredecessorBridge> {
  assertDistinctBridgeKeys(
    LABEL,
    input.predecessorContentKey,
    input.successorContentKey,
  );
  const metadata = bridgeMetadata(input);
  assertBridgeEpochsAndCommitments(metadata);
  await assertDocumentContentKeyMatchesCommitment({
    contentKey: input.predecessorContentKey,
    contentKeyCommitment: input.predecessorCommitment,
    contentKeyEpoch: input.predecessorEpoch,
    documentId: input.documentId,
  });
  await assertDocumentContentKeyMatchesCommitment({
    contentKey: input.successorContentKey,
    contentKeyCommitment: input.successorCommitment,
    contentKeyEpoch: input.successorEpoch,
    documentId: input.documentId,
  });
  const encrypted = await withDocumentContentKeyArtifactSealKey(
    {
      contentKey: input.successorContentKey,
      contentKeyEpoch: input.successorEpoch,
      documentId: input.documentId,
      purpose: "predecessor-bridge",
    },
    async (sealKey) => {
      const sealed = await encryptWithDek(
        input.predecessorContentKey,
        sealKey,
        bridgeAdditionalData(metadata),
      );
      const roundTripped = await decryptWithDek(
        sealed,
        sealKey,
        bridgeAdditionalData(metadata),
      );
      try {
        if (!sameBytes(roundTripped, input.predecessorContentKey)) {
          throwVerification(
            "hash_mismatch",
            `${LABEL} failed local round-trip verification`,
          );
        }
      } finally {
        roundTripped.fill(0);
      }
      return sealed;
    },
  );
  return {
    ...metadata,
    iv: bytesToBase64(encrypted.iv),
    wrappedKey: bytesToBase64(encrypted.ciphertext),
  };
}

/**
 * Unwrap the predecessor DEK from a bridge and prove it matches both the
 * caller's authoritative stored commitment for the predecessor epoch and the
 * bridge's own committed predecessor commitment before returning it.
 */
export async function unwrapDocumentContentKeyPredecessorBridge(input: {
  readonly bridge: DocumentContentKeyPredecessorBridge;
  readonly successorContentKey: Uint8Array;
  readonly expectedPredecessorCommitment: string;
}): Promise<Uint8Array> {
  const bridge = normalizeDocumentContentKeyPredecessorBridge(input.bridge);
  if (bridge.predecessorCommitment !== input.expectedPredecessorCommitment) {
    throwVerification(
      "hash_mismatch",
      `${LABEL} predecessor commitment does not match expected epoch commitment`,
    );
  }
  await assertDocumentContentKeyMatchesCommitment({
    contentKey: input.successorContentKey,
    contentKeyCommitment: bridge.successorCommitment,
    contentKeyEpoch: bridge.successorEpoch,
    documentId: bridge.documentId,
  });
  const predecessorKey = await openDocumentContentKeyArtifact(
    LABEL,
    {
      contentKey: input.successorContentKey,
      contentKeyEpoch: bridge.successorEpoch,
      documentId: bridge.documentId,
      purpose: "predecessor-bridge",
    },
    { iv: bridge.iv, ciphertext: bridge.wrappedKey },
    bridgeAdditionalData(bridge),
  );
  try {
    if (predecessorKey.byteLength !== AES_256_KEY_BYTES) {
      throwVerification("invalid_shape", `${LABEL} plaintext must be 32 bytes`);
    }
    await assertDocumentContentKeyMatchesCommitment({
      contentKey: predecessorKey,
      contentKeyCommitment: bridge.predecessorCommitment,
      contentKeyEpoch: bridge.predecessorEpoch,
      documentId: bridge.documentId,
    });
    return predecessorKey;
  } catch (error) {
    predecessorKey.fill(0);
    throw error;
  }
}
