import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import {
  MAX_DOCUMENT_CONTENT_KEY_EPOCH,
  SEALED_DOCUMENT_CONTENT_KEY_KEYRING_AEAD_OVERHEAD_BYTES,
  SEALED_DOCUMENT_CONTENT_KEY_KEYRING_ENTRY_BYTES,
  SEALED_DOCUMENT_CONTENT_KEY_KEYRING_HEADER_BYTES,
  sealedDocumentContentKeyKeyringBytes,
} from "@tearleads/validators/util";
import { decodeCanonicalBase64 } from "../../primitives/canonicalBase64";
import { bytesToHex, hexToBytes } from "../../primitives/hex";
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
import { assertDocumentContentKeyMatchesCommitment } from "./documentContentKeyCommitment";
import {
  DOCUMENT_CONTENT_KEY_KEYRING_SEAL_SUITE,
  type DocumentContentKeyKeyring,
  type DocumentContentKeyKeyringEntry,
  isVerifiedDocumentContentKeyKeyringEntryForDocument,
  makeVerifiedDocumentContentKeyKeyringEntry,
  type VerifiedDocumentContentKeyKeyringEntry,
} from "./documentContentKeyTypes";

const TEXT_ENCODER = new TextEncoder();
const LABEL = "document content-key keyring";

/**
 * Sealed DEK keyring plaintext layout, fixed width by construction (mirroring
 * `containerKekKeyring.ts`): an 8-byte header (u32 BE format version = 1,
 * u32 BE entry count) followed by one 64-byte record per predecessor epoch in
 * ascending order (32-byte raw commitment bytes, 32-byte raw DEK material).
 * Entry ordinal i IS contentKeyEpoch i + 1, so sealed byte length is an exact
 * equality for any `contentKeyEpoch`.
 */
export const DOCUMENT_CONTENT_KEY_KEYRING_FORMAT_VERSION = 1;
export const DOCUMENT_CONTENT_KEY_KEYRING_HEADER_BYTES =
  SEALED_DOCUMENT_CONTENT_KEY_KEYRING_HEADER_BYTES;
export const DOCUMENT_CONTENT_KEY_KEYRING_ENTRY_BYTES =
  SEALED_DOCUMENT_CONTENT_KEY_KEYRING_ENTRY_BYTES;

if (
  SEALED_DOCUMENT_CONTENT_KEY_KEYRING_AEAD_OVERHEAD_BYTES !==
    AES_GCM_TAG_BYTES ||
  SEALED_DOCUMENT_CONTENT_KEY_KEYRING_ENTRY_BYTES !== 32 + AES_256_KEY_BYTES
) {
  throw new Error(
    "Document content-key keyring wire arithmetic does not match its layout",
  );
}

function assertKeyringEpoch(contentKeyEpoch: number): void {
  if (
    !Number.isInteger(contentKeyEpoch) ||
    contentKeyEpoch < 2 ||
    contentKeyEpoch > MAX_DOCUMENT_CONTENT_KEY_EPOCH
  ) {
    throwVerification(
      "invalid_shape",
      `${LABEL} contentKeyEpoch must be an integer in [2, MAX_DOCUMENT_CONTENT_KEY_EPOCH]`,
    );
  }
}

export function expectedSealedDocumentContentKeyKeyringBytes(
  contentKeyEpoch: number,
): number {
  assertKeyringEpoch(contentKeyEpoch);
  return sealedDocumentContentKeyKeyringBytes(contentKeyEpoch);
}

function keyringAdditionalData(input: {
  readonly documentId: string;
  readonly contentKeyEpoch: number;
  readonly contentKeyCommitment: string;
}): Uint8Array<ArrayBuffer> {
  return TEXT_ENCODER.encode(
    serializeKeyingCanonicalJson({
      domain: "tearleads.document-content-key-keyring.aad",
      payload: {
        version: 1,
        sealingSuite: DOCUMENT_CONTENT_KEY_KEYRING_SEAL_SUITE,
        documentId: input.documentId,
        contentKeyEpoch: input.contentKeyEpoch,
        contentKeyCommitment: input.contentKeyCommitment,
      },
    }),
  );
}

function canonicalBase64(value: string, label: string): Uint8Array {
  return decodeCanonicalBase64({
    value,
    label,
    onError: (message) => throwVerification("invalid_shape", message),
  });
}

export function normalizeDocumentContentKeyKeyring(
  value: unknown,
): DocumentContentKeyKeyring {
  const record = assertExactKeys(
    value,
    [
      "contentKeyCommitment",
      "contentKeyEpoch",
      "documentId",
      "iv",
      "sealed",
      "sealingSuite",
      "version",
    ],
    LABEL,
  );
  const version = readPositiveInteger(record, "version", LABEL);
  if (version !== 1) {
    throwVerification("invalid_shape", `${LABEL} version is unsupported`);
  }
  const sealingSuite = readString(record, "sealingSuite", LABEL);
  if (sealingSuite !== DOCUMENT_CONTENT_KEY_KEYRING_SEAL_SUITE) {
    throwVerification("invalid_shape", `${LABEL} sealing suite is unsupported`);
  }
  const keyring: DocumentContentKeyKeyring = {
    version: 1,
    sealingSuite: DOCUMENT_CONTENT_KEY_KEYRING_SEAL_SUITE,
    documentId: readString(record, "documentId", LABEL),
    contentKeyEpoch: readPositiveInteger(record, "contentKeyEpoch", LABEL),
    contentKeyCommitment: readHashString(record, "contentKeyCommitment", LABEL),
    iv: readString(record, "iv", LABEL),
    sealed: readString(record, "sealed", LABEL),
  };
  if (keyring.documentId.length === 0) {
    throwVerification("invalid_shape", `${LABEL} documentId must not be empty`);
  }
  assertKeyringEpoch(keyring.contentKeyEpoch);
  const iv = canonicalBase64(keyring.iv, `${LABEL}.iv`);
  if (iv.byteLength !== AES_GCM_IV_BYTES) {
    throwVerification("invalid_shape", `${LABEL} IV must be 12 bytes`);
  }
  const sealed = canonicalBase64(keyring.sealed, `${LABEL}.sealed`);
  if (
    sealed.byteLength !==
    expectedSealedDocumentContentKeyKeyringBytes(keyring.contentKeyEpoch)
  ) {
    throwVerification(
      "invalid_shape",
      `${LABEL} sealed length does not match its contentKeyEpoch`,
    );
  }
  return keyring;
}

export function assertSealedDocumentContentKeyKeyringLength(
  keyring: DocumentContentKeyKeyring,
  contentKeyEpoch: number,
): void {
  const sealed = base64ToBytes(keyring.sealed);
  if (
    keyring.contentKeyEpoch !== contentKeyEpoch ||
    sealed.byteLength !==
      expectedSealedDocumentContentKeyKeyringBytes(contentKeyEpoch)
  ) {
    throwVerification(
      "invalid_shape",
      `${LABEL} sealed length does not match its contentKeyEpoch`,
    );
  }
}

export async function computeDocumentContentKeyKeyringHash(
  value: unknown,
): Promise<string> {
  const keyring = normalizeDocumentContentKeyKeyring(value);
  return computeKeyingDomainHash(
    "tearleads.keying.document-content-key-keyring",
    {
      version: keyring.version,
      sealingSuite: keyring.sealingSuite,
      documentId: keyring.documentId,
      contentKeyEpoch: keyring.contentKeyEpoch,
      contentKeyCommitment: keyring.contentKeyCommitment,
      iv: keyring.iv,
      sealed: keyring.sealed,
    },
  );
}

function encodeKeyringEntries(
  entries: readonly DocumentContentKeyKeyringEntry[],
): Uint8Array {
  const plaintext = new Uint8Array(
    DOCUMENT_CONTENT_KEY_KEYRING_HEADER_BYTES +
      entries.length * DOCUMENT_CONTENT_KEY_KEYRING_ENTRY_BYTES,
  );
  const view = new DataView(plaintext.buffer);
  view.setUint32(0, DOCUMENT_CONTENT_KEY_KEYRING_FORMAT_VERSION);
  view.setUint32(4, entries.length);
  for (const [index, entry] of entries.entries()) {
    const offset =
      DOCUMENT_CONTENT_KEY_KEYRING_HEADER_BYTES +
      index * DOCUMENT_CONTENT_KEY_KEYRING_ENTRY_BYTES;
    plaintext.set(hexToBytes(entry.contentKeyCommitment), offset);
    plaintext.set(entry.keyMaterial, offset + 32);
  }
  return plaintext;
}

const ENTRY_COMMITMENT_VERIFY_BATCH_SIZE = 64;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

async function verifyEntryCommitmentsInBatches(
  documentId: string,
  entries: readonly DocumentContentKeyKeyringEntry[],
): Promise<void> {
  for (
    let start = 0;
    start < entries.length;
    start += ENTRY_COMMITMENT_VERIFY_BATCH_SIZE
  ) {
    const batch = entries.slice(
      start,
      start + ENTRY_COMMITMENT_VERIFY_BATCH_SIZE,
    );
    await Promise.all(
      batch.map((entry) =>
        assertDocumentContentKeyMatchesCommitment({
          contentKey: entry.keyMaterial,
          contentKeyCommitment: entry.contentKeyCommitment,
          contentKeyEpoch: entry.contentKeyEpoch,
          documentId,
        }),
      ),
    );
  }
}

async function assertSealableEntries(input: {
  readonly documentId: string;
  readonly entries: readonly (
    | DocumentContentKeyKeyringEntry
    | VerifiedDocumentContentKeyKeyringEntry
  )[];
  readonly contentKeyEpoch: number;
  readonly successorContentKey: Uint8Array;
  readonly successorContentKeyCommitment: string;
}): Promise<void> {
  assertKeyringEpoch(input.contentKeyEpoch);
  if (input.entries.length !== input.contentKeyEpoch - 1) {
    throwVerification(
      "invalid_shape",
      `${LABEL} must contain exactly one entry per predecessor epoch`,
    );
  }
  await assertDocumentContentKeyMatchesCommitment({
    contentKey: input.successorContentKey,
    contentKeyCommitment: input.successorContentKeyCommitment,
    contentKeyEpoch: input.contentKeyEpoch,
    documentId: input.documentId,
  });
  const seenMaterial = new Set([bytesToHex(input.successorContentKey)]);
  const seenCommitments = new Set([input.successorContentKeyCommitment]);
  const unverifiedEntries: DocumentContentKeyKeyringEntry[] = [];
  for (const [index, entry] of input.entries.entries()) {
    const expectedEpoch = index + 1;
    if (entry.contentKeyEpoch !== expectedEpoch) {
      throwVerification(
        "invalid_shape",
        `${LABEL} entry ${index} must carry epoch ${expectedEpoch}`,
      );
    }
    if (entry.keyMaterial.byteLength !== AES_256_KEY_BYTES) {
      throwVerification(
        "invalid_shape",
        `${LABEL} entry ${index} key material must be 32 bytes`,
      );
    }
    if (!SHA256_HEX_PATTERN.test(entry.contentKeyCommitment)) {
      throwVerification(
        "hash_mismatch",
        `${LABEL} entry ${index} commitment must be a 64-character lowercase hex hash`,
      );
    }
    const materialHex = bytesToHex(entry.keyMaterial);
    if (
      seenMaterial.has(materialHex) ||
      seenCommitments.has(entry.contentKeyCommitment)
    ) {
      throwVerification(
        "key_epoch_reuse",
        `${LABEL} entry ${index} reuses key material or commitment`,
      );
    }
    seenMaterial.add(materialHex);
    seenCommitments.add(entry.contentKeyCommitment);
    if (
      !isVerifiedDocumentContentKeyKeyringEntryForDocument(
        entry,
        input.documentId,
      )
    ) {
      unverifiedEntries.push(entry);
    }
  }
  if (unverifiedEntries.length > 0) {
    await verifyEntryCommitmentsInBatches(input.documentId, unverifiedEntries);
  }
}

/**
 * Seals all predecessor DEKs `1..(contentKeyEpoch - 1)` under the current
 * `successorContentKey`. Entries already minted by
 * `verifyDocumentContentKeyKeyringEntry` for the same `documentId` avoid
 * redundant O(epoch) HKDF re-derivation; unbranded entries are verified in
 * bounded parallel batches before sealing.
 */
export async function sealDocumentContentKeyKeyring(input: {
  readonly documentId: string;
  readonly entries: readonly (
    | DocumentContentKeyKeyringEntry
    | VerifiedDocumentContentKeyKeyringEntry
  )[];
  readonly contentKeyEpoch: number;
  readonly successorContentKey: Uint8Array;
  readonly successorContentKeyCommitment: string;
}): Promise<DocumentContentKeyKeyring> {
  await assertSealableEntries(input);
  const metadata = {
    documentId: input.documentId,
    contentKeyEpoch: input.contentKeyEpoch,
    contentKeyCommitment: input.successorContentKeyCommitment,
  };
  const encodedPlaintext = encodeKeyringEntries(input.entries);
  let encrypted: Awaited<ReturnType<typeof encryptWithDek>>;
  try {
    encrypted = await encryptWithDek(
      encodedPlaintext,
      input.successorContentKey,
      keyringAdditionalData(metadata),
    );
  } finally {
    encodedPlaintext.fill(0);
  }
  const keyring: DocumentContentKeyKeyring = {
    version: 1,
    sealingSuite: DOCUMENT_CONTENT_KEY_KEYRING_SEAL_SUITE,
    documentId: input.documentId,
    contentKeyEpoch: input.contentKeyEpoch,
    contentKeyCommitment: input.successorContentKeyCommitment,
    iv: bytesToBase64(encrypted.iv),
    sealed: bytesToBase64(encrypted.ciphertext),
  };
  assertSealedDocumentContentKeyKeyringLength(keyring, input.contentKeyEpoch);
  const reopened = await openDocumentContentKeyKeyring({
    contentKeyEpoch: input.contentKeyEpoch,
    keyring,
    successorContentKey: input.successorContentKey,
  });
  try {
    for (const [index, entry] of reopened.entries()) {
      const sealedEntry = input.entries[index];
      if (
        !sealedEntry ||
        entry.contentKeyEpoch !== sealedEntry.contentKeyEpoch ||
        entry.contentKeyCommitment !== sealedEntry.contentKeyCommitment ||
        entry.keyMaterial.byteLength !== sealedEntry.keyMaterial.byteLength ||
        !entry.keyMaterial.every(
          (byte, byteIndex) => byte === sealedEntry.keyMaterial[byteIndex],
        )
      ) {
        throwVerification(
          "hash_mismatch",
          `${LABEL} failed local round-trip verification`,
        );
      }
    }
  } finally {
    for (const entry of reopened) entry.keyMaterial.fill(0);
  }
  return keyring;
}

export async function openDocumentContentKeyKeyring(input: {
  readonly contentKeyEpoch: number;
  readonly keyring: DocumentContentKeyKeyring;
  readonly successorContentKey: Uint8Array;
}): Promise<DocumentContentKeyKeyringEntry[]> {
  const keyring = normalizeDocumentContentKeyKeyring(input.keyring);
  assertSealedDocumentContentKeyKeyringLength(keyring, input.contentKeyEpoch);
  await assertDocumentContentKeyMatchesCommitment({
    contentKey: input.successorContentKey,
    contentKeyCommitment: keyring.contentKeyCommitment,
    contentKeyEpoch: keyring.contentKeyEpoch,
    documentId: keyring.documentId,
  });
  const plaintext = await decryptWithDek(
    {
      iv: base64ToBytes(keyring.iv),
      ciphertext: base64ToBytes(keyring.sealed),
    },
    input.successorContentKey,
    keyringAdditionalData(keyring),
  ).catch(() =>
    throwVerification(
      "hash_mismatch",
      `${LABEL} does not authenticate for its document and content-key epoch`,
    ),
  );
  try {
    const view = new DataView(
      plaintext.buffer,
      plaintext.byteOffset,
      plaintext.byteLength,
    );
    if (view.getUint32(0) !== DOCUMENT_CONTENT_KEY_KEYRING_FORMAT_VERSION) {
      throwVerification(
        "invalid_shape",
        `${LABEL} format version is unsupported`,
      );
    }
    const entryCount = view.getUint32(4);
    if (entryCount !== input.contentKeyEpoch - 1) {
      throwVerification(
        "invalid_shape",
        `${LABEL} entry count does not match its contentKeyEpoch`,
      );
    }
    const entries: DocumentContentKeyKeyringEntry[] = [];
    for (let index = 0; index < entryCount; index += 1) {
      const offset =
        DOCUMENT_CONTENT_KEY_KEYRING_HEADER_BYTES +
        index * DOCUMENT_CONTENT_KEY_KEYRING_ENTRY_BYTES;
      entries.push({
        contentKeyEpoch: index + 1,
        contentKeyCommitment: bytesToHex(
          plaintext.subarray(offset, offset + 32),
        ),
        keyMaterial: plaintext.slice(offset + 32, offset + 64),
      });
    }
    return entries;
  } finally {
    plaintext.fill(0);
  }
}

/**
 * Verifies that one recovered keyring entry's key material matches both its
 * own embedded commitment and the authoritative commitment stored for that
 * epoch, returning a document-bound verified entry that can be re-sealed
 * without redundant HKDF re-derivation.
 */
export async function verifyDocumentContentKeyKeyringEntry(input: {
  readonly documentId: string;
  readonly entry: DocumentContentKeyKeyringEntry;
  readonly expectedCommitment: string;
}): Promise<VerifiedDocumentContentKeyKeyringEntry> {
  if (input.entry.contentKeyCommitment !== input.expectedCommitment) {
    throwVerification(
      "hash_mismatch",
      `${LABEL} entry for epoch ${input.entry.contentKeyEpoch} does not match expected epoch commitment`,
    );
  }
  await assertDocumentContentKeyMatchesCommitment({
    contentKey: input.entry.keyMaterial,
    contentKeyCommitment: input.entry.contentKeyCommitment,
    contentKeyEpoch: input.entry.contentKeyEpoch,
    documentId: input.documentId,
  });
  return makeVerifiedDocumentContentKeyKeyringEntry(
    input.entry,
    input.documentId,
  );
}
