import { z } from "zod";
import { registerJsonSchemaFragment } from "../jsonSchema";
import {
  arraySchema,
  boundedStringSchema,
  loosePlainObject,
  nonEmptyStringSchema,
} from "../schema";
import {
  MAX_DOCUMENT_SYNC_AUTHORIZATION_PATH_REFS,
  MAX_DOCUMENT_SYNC_CONTENT_KEY_TARGETS,
} from "./documentSyncLimits";
import {
  base64Length,
  MAX_ACCESS_EVENT_NAME_LENGTH,
  ML_DSA87_SIGNATURE_BYTES,
  SHA256_HEX_LENGTH,
} from "./protocol";

/**
 * Shared wire arithmetic for document content-key predecessor bridges,
 * sealed DEK keyrings, and signed content-key bundles (#3588).
 *
 * Mirrors `containerKekKeyringWire.ts`: defines the exact sealed DEK keyring
 * length equation (`sealedDocumentContentKeyKeyringBytes(contentKeyEpoch)`)
 * and parse-time schemas consumed by `@tearleads/crypto`, the API, and the
 * client SDK so every layer shares one equation.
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
const ML_DSA87_SIGNATURE_BASE64_LENGTH = base64Length(ML_DSA87_SIGNATURE_BYTES);

const DocumentContentKeyArtifactVersionSchema = registerJsonSchemaFragment(
  z.custom<1>((value) => value === 1),
  { const: 1, type: "number" },
);

function integerRangeSchema(minimum: number, maximum: number) {
  return registerJsonSchemaFragment(
    z.custom<number>(
      (value) =>
        typeof value === "number" &&
        Number.isInteger(value) &&
        value >= minimum &&
        value <= maximum,
    ),
    { maximum, minimum, type: "integer" },
  );
}

export const DocumentContentKeyKeyringWireRecordSchema = loosePlainObject({
  contentKeyCommitment: boundedStringSchema(SHA256_HEX_LENGTH),
  contentKeyEpoch: integerRangeSchema(2, MAX_DOCUMENT_CONTENT_KEY_EPOCH),
  documentId: z.string(),
  iv: boundedStringSchema(AES_GCM_IV_BASE64_LENGTH),
  sealed: boundedStringSchema(
    MAX_SEALED_DOCUMENT_CONTENT_KEY_KEYRING_BASE64_LENGTH,
  ),
  sealingSuite: z.string(),
  version: DocumentContentKeyArtifactVersionSchema,
});

export type DocumentContentKeyKeyringWireRecord = z.infer<
  typeof DocumentContentKeyKeyringWireRecordSchema
>;

/**
 * Structural bound applied before any allocation-heavy or cryptographic work.
 * Exact length for the epoch, AEAD authentication, and per-entry commitment
 * verification happen in `@tearleads/crypto`.
 */
export function isDocumentContentKeyKeyringWireRecord(
  value: unknown,
): value is DocumentContentKeyKeyringWireRecord {
  return DocumentContentKeyKeyringWireRecordSchema.safeParse(value).success;
}

export const DocumentContentKeyPredecessorBridgeWireRecordSchema =
  loosePlainObject({
    documentId: z.string(),
    iv: boundedStringSchema(AES_GCM_IV_BASE64_LENGTH),
    predecessorCommitment: boundedStringSchema(SHA256_HEX_LENGTH),
    predecessorEpoch: integerRangeSchema(1, MAX_DOCUMENT_CONTENT_KEY_EPOCH - 1),
    successorCommitment: boundedStringSchema(SHA256_HEX_LENGTH),
    successorEpoch: integerRangeSchema(2, MAX_DOCUMENT_CONTENT_KEY_EPOCH),
    version: DocumentContentKeyArtifactVersionSchema,
    wrappedKey: boundedStringSchema(AES_GCM_WRAPPED_DEK_BASE64_LENGTH),
    wrappingSuite: z.string(),
  });

export type DocumentContentKeyPredecessorBridgeWireRecord = z.infer<
  typeof DocumentContentKeyPredecessorBridgeWireRecordSchema
>;

export function isDocumentContentKeyPredecessorBridgeWireRecord(
  value: unknown,
): value is DocumentContentKeyPredecessorBridgeWireRecord {
  return DocumentContentKeyPredecessorBridgeWireRecordSchema.safeParse(value)
    .success;
}

export const SignedDocumentContentKeyBundleWireRecordSchema = loosePlainObject({
  authorizingManifestHashes: arraySchema(
    boundedStringSchema(SHA256_HEX_LENGTH),
    MAX_DOCUMENT_SYNC_AUTHORIZATION_PATH_REFS,
  ),
  contentKeyCommitment: boundedStringSchema(SHA256_HEX_LENGTH),
  contentKeyEpoch: integerRangeSchema(1, MAX_DOCUMENT_CONTENT_KEY_EPOCH),
  documentId: nonEmptyStringSchema,
  linkSetManifestHash: boundedStringSchema(SHA256_HEX_LENGTH),
  openingContainerManifestHashes: arraySchema(
    boundedStringSchema(SHA256_HEX_LENGTH),
    MAX_DOCUMENT_SYNC_CONTENT_KEY_TARGETS,
  ),
  organizationId: nonEmptyStringSchema,
  predecessorBridgeHash: boundedStringSchema(SHA256_HEX_LENGTH).nullable(),
  sealedKeyringHash: boundedStringSchema(SHA256_HEX_LENGTH).nullable(),
  signature: boundedStringSchema(ML_DSA87_SIGNATURE_BASE64_LENGTH),
  signedAt: nonEmptyStringSchema,
  signerDeviceId: boundedStringSchema(MAX_ACCESS_EVENT_NAME_LENGTH),
  signerKeyFingerprint: boundedStringSchema(SHA256_HEX_LENGTH),
  signerUserId: nonEmptyStringSchema,
  version: DocumentContentKeyArtifactVersionSchema,
});

export type SignedDocumentContentKeyBundleWireRecord = z.infer<
  typeof SignedDocumentContentKeyBundleWireRecordSchema
>;

export function isSignedDocumentContentKeyBundleWireRecord(
  value: unknown,
): value is SignedDocumentContentKeyBundleWireRecord {
  return SignedDocumentContentKeyBundleWireRecordSchema.safeParse(value)
    .success;
}

/**
 * Maximum historical epochs one document DEK-log page may serve during
 * wrap-backstop recovery and keyring repair.
 */
export const DOCUMENT_DEK_LOG_PAGE_LIMIT = 256;
