import { z } from "zod";
import { registerJsonSchemaFragment } from "../jsonSchema";
import { boundedStringSchema, loosePlainObject } from "../schema";
import { base64Length, SHA256_HEX_LENGTH } from "./protocol";

/**
 * Shared wire arithmetic for document content-key predecessor bridges and
 * sealed DEK keyrings (#3588).
 *
 * Mirrors `containerKekKeyringWire.ts`: the server rejects a rotation whose
 * sealed DEK keyring ciphertext differs from
 * `sealedDocumentContentKeyKeyringBytes(contentKeyEpoch)`, and response guards
 * reject oversized payloads before cryptographic work. `@tearleads/crypto`
 * consumes these same constants for seal/open so one equation governs every
 * layer.
 */
export const MAX_DOCUMENT_CONTENT_KEY_EPOCH = 65536;
export const SEALED_DOCUMENT_CONTENT_KEY_KEYRING_HEADER_BYTES = 8;
export const SEALED_DOCUMENT_CONTENT_KEY_KEYRING_ENTRY_BYTES = 64;
export const SEALED_DOCUMENT_CONTENT_KEY_KEYRING_AEAD_OVERHEAD_BYTES = 16;

export function sealedDocumentContentKeyKeyringBytes(
  contentKeyEpoch: number,
): number {
  return (
    SEALED_DOCUMENT_CONTENT_KEY_KEYRING_HEADER_BYTES +
    (contentKeyEpoch - 1) * SEALED_DOCUMENT_CONTENT_KEY_KEYRING_ENTRY_BYTES +
    SEALED_DOCUMENT_CONTENT_KEY_KEYRING_AEAD_OVERHEAD_BYTES
  );
}

/** Parse ceiling: the base64 length of a DEK keyring sealed at the epoch cap. */
export const MAX_SEALED_DOCUMENT_CONTENT_KEY_KEYRING_BASE64_LENGTH =
  base64Length(
    sealedDocumentContentKeyKeyringBytes(MAX_DOCUMENT_CONTENT_KEY_EPOCH),
  );

const AES_GCM_IV_BASE64_LENGTH = base64Length(12);
const AES_GCM_WRAPPED_DEK_BASE64_LENGTH = base64Length(32 + 16);

const DocumentContentKeyArtifactVersionSchema = registerJsonSchemaFragment(
  z.custom<number>((value) => value === 1),
  { const: 1, type: "number" },
);

export const DocumentContentKeyKeyringWireRecordSchema = loosePlainObject({
  contentKeyCommitment: boundedStringSchema(SHA256_HEX_LENGTH),
  contentKeyEpoch: z.number().int().min(2).max(MAX_DOCUMENT_CONTENT_KEY_EPOCH),
  documentId: z.string(),
  iv: boundedStringSchema(AES_GCM_IV_BASE64_LENGTH),
  sealed: boundedStringSchema(
    MAX_SEALED_DOCUMENT_CONTENT_KEY_KEYRING_BASE64_LENGTH,
  ),
  sealingSuite: z.string(),
  version: DocumentContentKeyArtifactVersionSchema,
});

/**
 * Structural bound applied before any allocation-heavy or cryptographic work.
 * Exact length for the epoch, AEAD authentication, and per-entry commitment
 * verification happen in `@tearleads/crypto`.
 */
export function isDocumentContentKeyKeyringWireRecord(
  value: unknown,
): value is Record<string, unknown> {
  return DocumentContentKeyKeyringWireRecordSchema.safeParse(value).success;
}

export const DocumentContentKeyPredecessorBridgeWireRecordSchema =
  loosePlainObject({
    documentId: z.string(),
    iv: boundedStringSchema(AES_GCM_IV_BASE64_LENGTH),
    predecessorCommitment: boundedStringSchema(SHA256_HEX_LENGTH),
    predecessorEpoch: z
      .number()
      .int()
      .min(1)
      .max(MAX_DOCUMENT_CONTENT_KEY_EPOCH - 1),
    successorCommitment: boundedStringSchema(SHA256_HEX_LENGTH),
    successorEpoch: z.number().int().min(2).max(MAX_DOCUMENT_CONTENT_KEY_EPOCH),
    version: DocumentContentKeyArtifactVersionSchema,
    wrappedKey: boundedStringSchema(AES_GCM_WRAPPED_DEK_BASE64_LENGTH),
    wrappingSuite: z.string(),
  });

export function isDocumentContentKeyPredecessorBridgeWireRecord(
  value: unknown,
): value is Record<string, unknown> {
  return DocumentContentKeyPredecessorBridgeWireRecordSchema.safeParse(value)
    .success;
}

/**
 * Maximum historical epochs one document DEK-log page may serve during
 * wrap-backstop recovery and keyring repair.
 */
export const DOCUMENT_DEK_LOG_PAGE_LIMIT = 256;
