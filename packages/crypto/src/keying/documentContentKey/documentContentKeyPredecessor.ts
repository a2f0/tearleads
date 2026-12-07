import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import {
  AES_256_KEY_BYTES,
  decryptWithDek,
  encryptWithDek,
} from "../../primitives/symmetric";
import { encodeArtifactJson } from "../core/artifactJson";
import { serializeKeyingCanonicalJson } from "../core/canonical";
import { digestHex } from "../core/coreKeying";
import { throwCoreRefusal } from "../core/coreRefusal";
import { documentKeyingClient } from "../core/documentKeyingClient";
import { throwVerification } from "../core/shared";
import {
  assertDocumentContentKeyMatchesCommitment,
  deriveDocumentContentKeyArtifactSealKey,
} from "./documentContentKeyCommitment";
import {
  DOCUMENT_CONTENT_KEY_PREDECESSOR_WRAP_SUITE,
  type DocumentContentKeyPredecessorBridge,
  sameBytes,
} from "./documentContentKeyTypes";
import {
  BRIDGE_BOUND,
  type BridgeView,
  bridgeFromView,
  outcomeValue,
} from "./documentContentKeyWire";

const TEXT_ENCODER = new TextEncoder();
const LABEL = "document content-key predecessor bridge";

/*
 * A bridge is normalized and hashed by `@tearleads/core`
 * (`keying/document/content_key_bridge.rs`), which also holds a bridge about
 * to be created to its epochs and commitments. Wrapping and unwrapping take
 * the document's content keys, which stay here.
 */

function bridgeAdditionalData(input: {
  readonly documentId: string;
  readonly predecessorEpoch: number;
  readonly predecessorCommitment: string;
  readonly successorEpoch: number;
  readonly successorCommitment: string;
}): Uint8Array<ArrayBuffer> {
  return TEXT_ENCODER.encode(
    serializeKeyingCanonicalJson({
      domain: "tearleads.document-content-key-predecessor-bridge.aad",
      payload: {
        version: 1,
        wrappingSuite: DOCUMENT_CONTENT_KEY_PREDECESSOR_WRAP_SUITE,
        documentId: input.documentId,
        predecessorEpoch: input.predecessorEpoch,
        predecessorCommitment: input.predecessorCommitment,
        successorEpoch: input.successorEpoch,
        successorCommitment: input.successorCommitment,
      },
    }),
  );
}

/**
 * Holds a bridge about to be created to consecutive epochs of one document
 * under distinct commitments.
 */
function assertBridgeEpochsAndCommitments(input: {
  readonly documentId: string;
  readonly predecessorEpoch: number;
  readonly predecessorCommitment: string;
  readonly successorEpoch: number;
  readonly successorCommitment: string;
}): void {
  const { refusal } =
    documentKeyingClient.checkDocumentContentKeyPredecessorBridgeBinding({
      binding: encodeArtifactJson(
        {
          documentId: input.documentId,
          predecessorEpoch: input.predecessorEpoch,
          predecessorCommitment: input.predecessorCommitment,
          successorEpoch: input.successorEpoch,
          successorCommitment: input.successorCommitment,
        },
        BRIDGE_BOUND,
      ),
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
  if (
    input.predecessorContentKey.byteLength !== AES_256_KEY_BYTES ||
    input.successorContentKey.byteLength !== AES_256_KEY_BYTES
  ) {
    throwVerification("invalid_shape", `${LABEL} keys must be 32 bytes`);
  }
  if (sameBytes(input.predecessorContentKey, input.successorContentKey)) {
    throwVerification(
      "key_epoch_reuse",
      `${LABEL} must use distinct key material`,
    );
  }
  const metadata = {
    version: 1,
    wrappingSuite: DOCUMENT_CONTENT_KEY_PREDECESSOR_WRAP_SUITE,
    documentId: input.documentId,
    predecessorEpoch: input.predecessorEpoch,
    predecessorCommitment: input.predecessorCommitment,
    successorEpoch: input.successorEpoch,
    successorCommitment: input.successorCommitment,
  } as const;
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
  const sealKey = deriveDocumentContentKeyArtifactSealKey({
    contentKey: input.successorContentKey,
    contentKeyEpoch: input.successorEpoch,
    documentId: input.documentId,
    purpose: "predecessor-bridge",
  });
  let encrypted: Awaited<ReturnType<typeof encryptWithDek>>;
  try {
    encrypted = await encryptWithDek(
      input.predecessorContentKey,
      sealKey,
      bridgeAdditionalData(metadata),
    );
    const roundTripped = await decryptWithDek(
      encrypted,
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
  } finally {
    sealKey.fill(0);
  }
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
  const sealKey = deriveDocumentContentKeyArtifactSealKey({
    contentKey: input.successorContentKey,
    contentKeyEpoch: bridge.successorEpoch,
    documentId: bridge.documentId,
    purpose: "predecessor-bridge",
  });
  let predecessorKey: Uint8Array;
  try {
    predecessorKey = await decryptWithDek(
      {
        iv: base64ToBytes(bridge.iv),
        ciphertext: base64ToBytes(bridge.wrappedKey),
      },
      sealKey,
      bridgeAdditionalData(bridge),
    ).catch(() =>
      throwVerification(
        "hash_mismatch",
        `${LABEL} does not authenticate for its document and content-key epoch`,
      ),
    );
  } finally {
    sealKey.fill(0);
  }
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
