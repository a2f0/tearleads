import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";

export interface VersionVectorSpan {
  readonly endCounter: number;
  readonly peerId: string;
  readonly startCounter: number;
}

const MAX_U64 = (1n << 64n) - 1n;

function pushUvarint(out: number[], raw: bigint): void {
  let value = raw;
  while (value >= 0x80n) {
    out.push(Number((value & 0x7fn) | 0x80n));
    value >>= 7n;
  }
  out.push(Number(value));
}

function readUvarint(bytes: Uint8Array, cursor: { offset: number }): bigint {
  let result = 0n;
  let shift = 0n;
  while (cursor.offset < bytes.length) {
    const byte = bytes[cursor.offset] ?? 0;
    cursor.offset += 1;
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return result;
    }
    shift += 7n;
    if (shift > 63n) {
      throw new Error("Version vector varint overflow.");
    }
  }
  throw new Error("Unexpected end of version vector varint.");
}

function zigzagEncodeI32(counter: number): bigint {
  if (!Number.isInteger(counter) || counter < 0 || counter > 0x7fff_ffff) {
    throw new Error(`Invalid version vector counter: ${counter}`);
  }
  return BigInt(counter) << 1n;
}

function zigzagDecodeI32(encoded: bigint): number {
  const signed = (encoded >> 1n) ^ -(encoded & 1n);
  return Number(signed);
}

function parsePeerId(peerId: string): bigint {
  if (!/^\d+$/u.test(peerId)) {
    throw new Error("Version vector peer id must be numeric.");
  }
  const value = BigInt(peerId);
  if (value < 0n || value > MAX_U64) {
    throw new Error("Version vector peer id out of u64 range.");
  }
  return value;
}

function decodeVersionVector(encoded: string): Map<string, number> {
  const bytes = base64ToBytes(encoded);
  const cursor = { offset: 0 };
  const count = Number(readUvarint(bytes, cursor));
  const entries = new Map<string, number>();
  for (let index = 0; index < count; index += 1) {
    const peer = readUvarint(bytes, cursor).toString();
    const counter = zigzagDecodeI32(readUvarint(bytes, cursor));
    if (counter > 0) {
      entries.set(peer, Math.max(entries.get(peer) ?? 0, counter));
    }
  }
  return entries;
}

function encodeEntries(entries: ReadonlyMap<string, number>): string {
  const positive = [...entries.entries()].filter(([, counter]) => counter > 0);
  const out: number[] = [];
  pushUvarint(out, BigInt(positive.length));
  for (const [peerId, counter] of positive) {
    pushUvarint(out, parsePeerId(peerId));
    pushUvarint(out, zigzagEncodeI32(counter));
  }
  return bytesToBase64(new Uint8Array(out));
}

export function encodeVersionVectorCounters(
  counters: Readonly<Record<string, number>>,
): string {
  const entries = new Map<string, number>();
  for (const [peerId, counter] of Object.entries(counters)) {
    parsePeerId(peerId);
    if (counter > 0) {
      entries.set(peerId, counter);
    }
  }
  return encodeEntries(entries);
}

export function mergeVersionVectors(
  encodedVersionVectors: ReadonlyArray<string>,
): string {
  const merged = new Map<string, number>();
  for (const encoded of encodedVersionVectors) {
    for (const [peerId, counter] of decodeVersionVector(encoded)) {
      merged.set(peerId, Math.max(merged.get(peerId) ?? 0, counter));
    }
  }
  return encodeEntries(merged);
}

export function listVersionVectorSpans(input: {
  readonly partialEndVersionVector: string;
  readonly partialStartVersionVector: string;
}): VersionVectorSpan[] {
  const startEntries = decodeVersionVector(input.partialStartVersionVector);
  const endEntries = decodeVersionVector(input.partialEndVersionVector);
  const spans: VersionVectorSpan[] = [];

  for (const [peerId, startCounter] of startEntries) {
    const endCounter = endEntries.get(peerId) ?? 0;
    if (startCounter > endCounter) {
      throw new Error("Version vector end must cover start.");
    }
  }

  for (const [peerId, endCounter] of endEntries) {
    const startCounter = startEntries.get(peerId) ?? 0;
    if (endCounter <= startCounter) {
      continue;
    }
    spans.push({ endCounter, peerId, startCounter });
  }

  return spans.sort((left, right) => left.peerId.localeCompare(right.peerId));
}
