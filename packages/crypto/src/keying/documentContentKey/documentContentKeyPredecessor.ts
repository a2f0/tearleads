import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import { MAX_DOCUMENT_CONTENT_KEY_EPOCH } from "@tearleads/validators/util";
import { decodeCanonicalBase64 } from "../../primitives/canonicalBase64";
import {
  AES_256_KEY_BYTES,
  AES_GCM_IV_BYTES,
  AES_GCM_TAG_BYTES,
  decryptWithDek,
  encryptWithDek,
} from "../../primitives/symmetric";
import {
  computeKeyingDomainHash,
  serializeKeyingCanonicalJson,
} from "../core/canonical";
import {
  assertExactKeys,
  readHashString,
  readPositiveInteger,
  readString,
  throwVerification,
} from "../core/shared";
import {
  assertDocumentContentKeyMatchesCommitment,
  deriveDocumentContentKeyArtifactSealKey,
} from "./documentContentKeyCommitment";
import {
  DOCUMENT_CONTENT_KEY_PREDECESSOR_WRAP_SUITE,
  type DocumentContentKeyPredecessorBridge,
} from "./documentContentKeyTypes";

const TEXT_ENCODER = new TextEncoder();
const LABEL = "document content-key predecessor bridge";

function sameKeyMaterial(left: Uint8Array, right: Uint8Array): boolean {
  return (
    left.byteLength === right.byteLength &&
    left.every((value, index) => value === right[index])
  );
}

function canonicalBase64(value: string, label: string): Uint8Array {
  return decodeCanonicalBase64({
    value,
    label,
    onError: (message) => throwVerification("invalid_shape", message),
  });
}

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

function assertBridgeEpochsAndCommitments(input: {
  readonly documentId: string;
  readonly predecessorEpoch: number;
  readonly predecessorCommitment: string;
  readonly successorEpoch: number;
  readonly successorCommitment: string;
}): void {
  if (input.documentId.length === 0) {
    throwVerification("invalid_shape", `${LABEL} documentId must not be empty`);
  }
  if (
    input.successorEpoch < 2 ||
    input.successorEpoch > MAX_DOCUMENT_CONTENT_KEY_EPOCH ||
    input.predecessorEpoch !== input.successorEpoch - 1
  ) {
    throwVerification(
      "invalid_shape",
      `${LABEL} must connect consecutive epochs within [1, MAX_DOCUMENT_CONTENT_KEY_EPOCH]`,
    );
  }
  if (input.predecessorCommitment === input.successorCommitment) {
    throwVerification(
      "key_epoch_reuse",
      `${LABEL} must connect distinct epoch commitments`,
    );
  }
}

export function normalizeDocumentContentKeyPredecessorBridge(
  value: unknown,
): DocumentContentKeyPredecessorBridge {
  const record = assertExactKeys(
    value,
    [
      "documentId",
      "iv",
      "predecessorCommitment",
      "predecessorEpoch",
      "successorCommitment",
      "successorEpoch",
      "version",
      "wrappedKey",
      "wrappingSuite",
    ],
    LABEL,
  );
  const version = readPositiveInteger(record, "version", LABEL);
  if (version !== 1) {
    throwVerification("invalid_shape", `${LABEL} version is unsupported`);
  }
  const wrappingSuite = readString(record, "wrappingSuite", LABEL);
  if (wrappingSuite !== DOCUMENT_CONTENT_KEY_PREDECESSOR_WRAP_SUITE) {
    throwVerification(
      "invalid_shape",
      `${LABEL} wrapping suite is unsupported`,
    );
  }
  const bridge: DocumentContentKeyPredecessorBridge = {
    version: 1,
    wrappingSuite: DOCUMENT_CONTENT_KEY_PREDECESSOR_WRAP_SUITE,
    documentId: readString(record, "documentId", LABEL),
    predecessorEpoch: readPositiveInteger(record, "predecessorEpoch", LABEL),
    predecessorCommitment: readHashString(
      record,
      "predecessorCommitment",
      LABEL,
    ),
    successorEpoch: readPositiveInteger(record, "successorEpoch", LABEL),
    successorCommitment: readHashString(record, "successorCommitment", LABEL),
    iv: readString(record, "iv", LABEL),
    wrappedKey: readString(record, "wrappedKey", LABEL),
  };
  assertBridgeEpochsAndCommitments(bridge);
  const iv = canonicalBase64(bridge.iv, `${LABEL}.iv`);
  if (iv.byteLength !== AES_GCM_IV_BYTES) {
    throwVerification("invalid_shape", `${LABEL} IV must be 12 bytes`);
  }
  const wrappedKey = canonicalBase64(bridge.wrappedKey, `${LABEL}.wrappedKey`);
  if (wrappedKey.byteLength !== AES_256_KEY_BYTES + AES_GCM_TAG_BYTES) {
    throwVerification("invalid_shape", `${LABEL} ciphertext must be 48 bytes`);
  }
  return bridge;
}

export async function computeDocumentContentKeyPredecessorBridgeHash(
  value: unknown,
): Promise<string> {
  const bridge = normalizeDocumentContentKeyPredecessorBridge(value);
  return computeKeyingDomainHash(
    "tearleads.keying.document-content-key-predecessor-bridge",
    {
      version: bridge.version,
      wrappingSuite: bridge.wrappingSuite,
      documentId: bridge.documentId,
      predecessorEpoch: bridge.predecessorEpoch,
      predecessorCommitment: bridge.predecessorCommitment,
      successorEpoch: bridge.successorEpoch,
      successorCommitment: bridge.successorCommitment,
      iv: bridge.iv,
      wrappedKey: bridge.wrappedKey,
    },
  );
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
  if (sameKeyMaterial(input.predecessorContentKey, input.successorContentKey)) {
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
      if (!sameKeyMaterial(roundTripped, input.predecessorContentKey)) {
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
}
