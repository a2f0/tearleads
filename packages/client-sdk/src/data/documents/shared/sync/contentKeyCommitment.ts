import { deriveDocumentContentKeyCommitment } from "@tearleads/crypto";
import { importContentKeyMaterial } from "../contentRecordKeys";

/**
 * Commits to a document's content key for one epoch without revealing it.
 * Implemented once in `@tearleads/crypto` so document DEK bridges, sealed DEK
 * keyrings, signed content-key bundles, and SDK record verification share one
 * derivation.
 */
export { deriveDocumentContentKeyCommitment };

/** A content key ready to encrypt or decrypt, with the commitment it signs. */
export interface DocumentContentKey {
  readonly commitment: string;
  readonly material: CryptoKey;
}

export async function openDocumentContentKey(input: {
  readonly contentKey: Uint8Array;
  readonly contentKeyEpoch: number;
  readonly documentId: string;
}): Promise<DocumentContentKey> {
  const [commitment, material] = await Promise.all([
    deriveDocumentContentKeyCommitment(input),
    importContentKeyMaterial(input.contentKey),
  ]);
  return { commitment, material };
}

/** Raised when an unwrapped key is not the one its epoch committed to. */
export class DocumentContentKeyCommitmentError extends Error {
  constructor(contentKeyEpoch: number) {
    super(
      `Document content key for epoch ${contentKeyEpoch} does not match its epoch's commitment`,
    );
    this.name = "DocumentContentKeyCommitmentError";
  }
}

/**
 * Throws `DocumentContentKeyCommitmentError` unless `contentKey` is the key
 * `contentKeyCommitment` names. Kept distinct from `@tearleads/crypto`'s
 * `assertDocumentContentKeyMatchesCommitment` (which throws
 * `KeyingVerificationError`) so sync availability handling classifies a
 * mismatched 32-byte key separately from structural verification errors.
 */
export async function assertDocumentContentKeyCommitment(input: {
  readonly contentKey: Uint8Array;
  readonly contentKeyCommitment: string;
  readonly contentKeyEpoch: number;
  readonly documentId: string;
}): Promise<void> {
  if (
    (await deriveDocumentContentKeyCommitment(input)) !==
    input.contentKeyCommitment
  ) {
    throw new DocumentContentKeyCommitmentError(input.contentKeyEpoch);
  }
}
