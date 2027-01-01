import {
  AES_256_KEY_BYTES,
  AES_GCM_TAG_BYTES,
} from "../../primitives/symmetric";
import { throwVerification } from "./shared";

/**
 * The plaintext of every sealed keyring, fixed width by construction: an
 * 8-byte header (u32 BE format version, u32 BE record count), then one 64-byte
 * record per predecessor key epoch in ascending order (the 32-byte hash that
 * names the key, then its 32 bytes of material). Record i is key epoch i + 1,
 * so a keyring's sealed length is an equality, never a bound.
 */
export const KEY_RECORDS_FORMAT_VERSION = 1;
const HEADER_BYTES = 8;
const NAME_BYTES = 32;
const RECORD_BYTES = NAME_BYTES + AES_256_KEY_BYTES;

export interface KeyRecord {
  readonly name: Uint8Array;
  readonly keyMaterial: Uint8Array;
}

/** Holds the sizes `@tearleads/validators` has for a keyring to this layout. */
export function assertKeyRecordLayout(
  label: string,
  wire: {
    readonly headerBytes: number;
    readonly entryBytes: number;
    readonly keyBytes: number;
    readonly aeadOverheadBytes: number;
  },
): void {
  if (
    wire.headerBytes !== HEADER_BYTES ||
    wire.entryBytes !== RECORD_BYTES ||
    wire.keyBytes !== AES_256_KEY_BYTES ||
    wire.aeadOverheadBytes !== AES_GCM_TAG_BYTES
  ) {
    throw new Error(`${label} wire arithmetic does not match its layout`);
  }
}

export function encodeKeyRecords(records: readonly KeyRecord[]): Uint8Array {
  const plaintext = new Uint8Array(
    HEADER_BYTES + records.length * RECORD_BYTES,
  );
  const view = new DataView(plaintext.buffer);
  view.setUint32(0, KEY_RECORDS_FORMAT_VERSION);
  view.setUint32(4, records.length);
  for (const [index, { keyMaterial, name }] of records.entries()) {
    const offset = HEADER_BYTES + index * RECORD_BYTES;
    plaintext.set(name, offset);
    plaintext.set(keyMaterial, offset + NAME_BYTES);
  }
  return plaintext;
}

/**
 * The records of an opened keyring, whose header must state this format and
 * `count` records. Each refusal is the caller's own words. `name` views
 * `plaintext`; `keyMaterial` is a copy the caller may keep.
 */
export function decodeKeyRecords(
  plaintext: Uint8Array,
  count: number,
  refusals: { readonly version: string; readonly count: string },
): KeyRecord[] {
  const view = new DataView(
    plaintext.buffer,
    plaintext.byteOffset,
    plaintext.byteLength,
  );
  if (view.getUint32(0) !== KEY_RECORDS_FORMAT_VERSION) {
    throwVerification("invalid_shape", refusals.version);
  }
  if (view.getUint32(4) !== count) {
    throwVerification("invalid_shape", refusals.count);
  }
  return Array.from({ length: count }, (_, index) => {
    const offset = HEADER_BYTES + index * RECORD_BYTES;
    const material = offset + NAME_BYTES;
    return {
      name: plaintext.subarray(offset, material),
      keyMaterial: plaintext.slice(material, offset + RECORD_BYTES),
    };
  });
}
