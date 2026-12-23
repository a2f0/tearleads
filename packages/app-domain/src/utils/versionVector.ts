import { base64ToBytes } from "@tearleads/encoding";

const MAX_U64_VARINT_BYTES = 10;
const MAX_U32_VARINT_BYTES = 5;

interface Cursor {
  offset: number;
}

function readVarintU64(bytes: Uint8Array, cursor: Cursor): bigint {
  let result = 0n;
  let shift = 0n;

  for (let index = 0; index < MAX_U64_VARINT_BYTES; index += 1) {
    if (cursor.offset >= bytes.length) {
      throw new Error(
        "Invalid version vector: unexpected end of buffer while decoding u64 varint.",
      );
    }
    const byte = bytes[cursor.offset] ?? 0;
    cursor.offset += 1;
    if (index === MAX_U64_VARINT_BYTES - 1 && byte > 1) {
      throw new Error("Invalid version vector: u64 varint overflow.");
    }
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return result;
    }
    shift += 7n;
  }

  throw new Error("Invalid version vector: u64 varint exceeded 10 bytes.");
}

function readVarintZigzagI32(bytes: Uint8Array, cursor: Cursor): number {
  let raw = 0;
  let shift = 0;

  for (let index = 0; index < MAX_U32_VARINT_BYTES; index += 1) {
    if (cursor.offset >= bytes.length) {
      throw new Error(
        "Invalid version vector: unexpected end of buffer while decoding i32 varint.",
      );
    }
    const byte = bytes[cursor.offset] ?? 0;
    cursor.offset += 1;
    if (index === MAX_U32_VARINT_BYTES - 1 && byte > 0x0f) {
      throw new Error("Invalid version vector: i32 varint overflow.");
    }
    raw |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return (raw >>> 1) ^ -(raw & 1);
    }
    shift += 7;
  }

  throw new Error("Invalid version vector: i32 varint exceeded 5 bytes.");
}

/**
 * Canonical base64-encoded empty Loro `VersionVector` (postcard `Map<u64, i32>`
 * with 0 entries: a single zero varint byte `0x00`).
 */
export const EMPTY_VERSION_VECTOR = "AA==";

/**
 * Decodes a base64-encoded Loro `VersionVector` (postcard `Map<u64, i32>`)
 * directly in TypeScript without any JS WASM CRDT runtime.
 */
function decodeVersionVectorEntries(
  encoded: string | null | undefined,
): Map<string, number> {
  const entries = new Map<string, number>();
  if (!encoded) {
    return entries;
  }

  const bytes = base64ToBytes(encoded);
  const cursor: Cursor = { offset: 0 };
  const rawCount = readVarintU64(bytes, cursor);
  const count = Number(rawCount);
  if (
    !Number.isSafeInteger(count) ||
    count < 0 ||
    count > bytes.length - cursor.offset
  ) {
    throw new Error(
      "Invalid version vector: declared entry count exceeds remaining buffer length.",
    );
  }

  for (let index = 0; index < count; index += 1) {
    const peerId = readVarintU64(bytes, cursor).toString();
    const counter = readVarintZigzagI32(bytes, cursor);
    entries.set(peerId, counter);
  }

  return entries;
}

/** The peers whose operations a version holds. */
export function versionVectorPeers(
  encoded: string | null | undefined,
): ReadonlySet<string> {
  return new Set(decodeVersionVectorEntries(encoded).keys());
}

/**
 * Pure canonical equality comparison for base64-encoded Loro version vectors.
 */
export function versionVectorsEqual(
  left: string | null | undefined,
  right: string | null | undefined,
): boolean {
  const leftEntries = decodeVersionVectorEntries(left);
  const rightEntries = decodeVersionVectorEntries(right);

  if (leftEntries.size !== rightEntries.size) {
    return false;
  }

  for (const [peerId, leftCounter] of leftEntries) {
    if (rightEntries.get(peerId) !== leftCounter) {
      return false;
    }
  }

  return true;
}
