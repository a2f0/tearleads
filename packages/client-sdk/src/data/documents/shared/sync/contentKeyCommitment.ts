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
 * `contentKeyCommitment` names. The honest cause of a mismatch is a wrap that
 * is not the epoch's: this device cannot read the epoch until it is served the
 * right one, and no verdict reached under its key would be the writer's. Kept
 * as a thin wrapper around `@tearleads/crypto`'s
 * `deriveDocumentContentKeyCommitment` so existing SDK callers keep
 * `DocumentContentKeyCommitmentError`.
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
