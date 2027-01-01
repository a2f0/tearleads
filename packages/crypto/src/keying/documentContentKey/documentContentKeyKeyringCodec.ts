import {
  SEALED_DOCUMENT_CONTENT_KEY_KEYRING_AEAD_OVERHEAD_BYTES,
  SEALED_DOCUMENT_CONTENT_KEY_KEYRING_ENTRY_BYTES,
  SEALED_DOCUMENT_CONTENT_KEY_KEYRING_HEADER_BYTES,
} from "@tearleads/validators/util";
import { bytesToHex, hexToBytes } from "../../primitives/hex";
import { AES_256_KEY_BYTES } from "../../primitives/symmetric";
import {
  assertKeyRecordLayout,
  decodeKeyRecords,
  encodeKeyRecords,
  KEY_RECORDS_FORMAT_VERSION,
} from "../core/keyRecords";
import type { DocumentContentKeyKeyringEntry } from "./documentContentKeyTypes";

const LABEL = "document content-key keyring";

/**
 * The plaintext is laid out as `keyRecords.ts` says, each record named by the
 * commitment to its key. Record i is contentKeyEpoch i + 1.
 */
export const DOCUMENT_CONTENT_KEY_KEYRING_FORMAT_VERSION =
  KEY_RECORDS_FORMAT_VERSION;
export const DOCUMENT_CONTENT_KEY_KEYRING_HEADER_BYTES =
  SEALED_DOCUMENT_CONTENT_KEY_KEYRING_HEADER_BYTES;
export const DOCUMENT_CONTENT_KEY_KEYRING_ENTRY_BYTES =
  SEALED_DOCUMENT_CONTENT_KEY_KEYRING_ENTRY_BYTES;

assertKeyRecordLayout("Document content-key keyring", {
  headerBytes: DOCUMENT_CONTENT_KEY_KEYRING_HEADER_BYTES,
  entryBytes: DOCUMENT_CONTENT_KEY_KEYRING_ENTRY_BYTES,
  keyBytes: AES_256_KEY_BYTES,
  aeadOverheadBytes: SEALED_DOCUMENT_CONTENT_KEY_KEYRING_AEAD_OVERHEAD_BYTES,
});

export function encodeDocumentContentKeyKeyringEntries(
  entries: readonly DocumentContentKeyKeyringEntry[],
): Uint8Array {
  return encodeKeyRecords(
    entries.map(({ contentKeyCommitment, keyMaterial }) => ({
      name: hexToBytes(contentKeyCommitment),
      keyMaterial,
    })),
  );
}

export function decodeDocumentContentKeyKeyringPlaintext(
  plaintext: Uint8Array,
  contentKeyEpoch: number,
): DocumentContentKeyKeyringEntry[] {
  return decodeKeyRecords(plaintext, contentKeyEpoch - 1, {
    version: `${LABEL} format version is unsupported`,
    count: `${LABEL} entry count does not match its contentKeyEpoch`,
  }).map(({ keyMaterial, name }, index) => ({
    contentKeyEpoch: index + 1,
    contentKeyCommitment: bytesToHex(name),
    keyMaterial,
  }));
}
