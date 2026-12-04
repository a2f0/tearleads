import {
  SEALED_DOCUMENT_CONTENT_KEY_KEYRING_AEAD_OVERHEAD_BYTES,
  SEALED_DOCUMENT_CONTENT_KEY_KEYRING_ENTRY_BYTES,
  SEALED_DOCUMENT_CONTENT_KEY_KEYRING_HEADER_BYTES,
} from "@tearleads/validators/util";
import { bytesToHex, hexToBytes } from "../../primitives/hex";
import {
  AES_256_KEY_BYTES,
  AES_GCM_TAG_BYTES,
} from "../../primitives/symmetric";
import { throwVerification } from "../core/shared";
import type { DocumentContentKeyKeyringEntry } from "./documentContentKeyTypes";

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

export function encodeDocumentContentKeyKeyringEntries(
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

export function decodeDocumentContentKeyKeyringPlaintext(
  plaintext: Uint8Array,
  contentKeyEpoch: number,
): DocumentContentKeyKeyringEntry[] {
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
  if (entryCount !== contentKeyEpoch - 1) {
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
      contentKeyCommitment: bytesToHex(plaintext.subarray(offset, offset + 32)),
      keyMaterial: plaintext.slice(offset + 32, offset + 64),
    });
  }
  return entries;
}
