/**
 * Minimal synchronous OPFS access-handle contract matching the browser
 * Dedicated Worker `FileSystemSyncAccessHandle` API.
 */
export interface SyncAccessHandleLike {
  read(buffer: ArrayBufferView, options?: { readonly at?: number }): number;
  write(buffer: ArrayBufferView, options?: { readonly at?: number }): number;
  getSize(): number;
  truncate(newSize: number): void;
  flush(): void;
  close(): void;
}

export interface BlobSlot {
  readonly keyBytesLength: number;
  readonly valueOffset: number;
  readonly valueLength: number;
  readonly recordSize: number;
}

export interface ParsedPackRecord {
  readonly op: typeof OP_PUT | typeof OP_DEL;
  readonly key: string;
  readonly keyLen: number;
  readonly valLen: number;
  readonly recordSize: number;
}

type PackRecordScanOutcome =
  | { readonly kind: "record"; readonly record: ParsedPackRecord }
  | { readonly kind: "torn-tail" }
  | { readonly kind: "corrupt"; readonly reason: string };

export const OP_PUT = 1;
export const OP_DEL = 2;
const MAGIC_HEADER = 0x544c4250; // "TLBP"
const MAGIC_TAIL = 0x50424c54; // "PBLT"
// 4 magic + 1 op + 4 keyLen + 4 valLen + 4 crc32
export const RECORD_HEADER_BYTES = 17;
const RECORD_TAIL_BYTES = 4;
const MAX_KEY_BYTES = 1024;
export const MAX_BLOB_BYTES = 256 * 1024 * 1024;

export const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let bit = 0; bit < 8; bit += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function updateCrc32(crc: number, bytes: Uint8Array): number {
  let state = crc >>> 0;
  for (let i = 0; i < bytes.byteLength; i += 1) {
    const byte = bytes[i] ?? 0;
    state = (CRC32_TABLE[(state ^ byte) & 0xff] ?? 0) ^ (state >>> 8);
  }
  return state >>> 0;
}

function computeRecordCrc32(
  metaBytes: Uint8Array,
  keyBytes: Uint8Array,
  valueBytes: Uint8Array,
): number {
  let crc = 0xffffffff;
  crc = updateCrc32(crc, metaBytes);
  crc = updateCrc32(crc, keyBytes);
  if (valueBytes.byteLength > 0) {
    crc = updateCrc32(crc, valueBytes);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function readExact(
  handle: SyncAccessHandleLike,
  length: number,
  at: number,
): Uint8Array | null {
  const buf = new Uint8Array(length);
  const read = handle.read(buf, { at });
  return read === length ? buf : null;
}

export function writeAll(
  handle: SyncAccessHandleLike,
  bytes: Uint8Array,
  at: number,
): void {
  const written = handle.write(bytes, { at });
  if (written !== bytes.byteLength) {
    throw new Error(
      `OPFS SyncAccessHandle short write (${written}/${bytes.byteLength} bytes).`,
    );
  }
}

export function encodeStorageKey(storageKey: string): Uint8Array {
  if (storageKey.length === 0) {
    throw new Error("OPFS blob storageKey must not be empty.");
  }
  const keyBytes = utf8Encoder.encode(storageKey);
  if (keyBytes.byteLength > MAX_KEY_BYTES) {
    throw new Error(
      `OPFS blob storageKey exceeds ${MAX_KEY_BYTES}-byte UTF-8 limit.`,
    );
  }
  return keyBytes;
}

export function encodeRecordFrame(
  op: typeof OP_PUT | typeof OP_DEL,
  keyBytes: Uint8Array,
  valueBytes: Uint8Array,
): Uint8Array {
  const total =
    RECORD_HEADER_BYTES +
    keyBytes.byteLength +
    valueBytes.byteLength +
    RECORD_TAIL_BYTES;
  const frame = new Uint8Array(total);
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  view.setUint32(0, MAGIC_HEADER, false);
  view.setUint8(4, op);
  view.setUint32(5, keyBytes.byteLength, false);
  view.setUint32(9, valueBytes.byteLength, false);
  const crc = computeRecordCrc32(frame.subarray(4, 13), keyBytes, valueBytes);
  view.setUint32(13, crc, false);
  frame.set(keyBytes, RECORD_HEADER_BYTES);
  if (valueBytes.byteLength > 0) {
    frame.set(valueBytes, RECORD_HEADER_BYTES + keyBytes.byteLength);
  }
  view.setUint32(total - RECORD_TAIL_BYTES, MAGIC_TAIL, false);
  return frame;
}

function isAllZeroRemainder(
  pack: SyncAccessHandleLike,
  offset: number,
  totalSize: number,
): boolean | null {
  const chunkSize = 64 * 1024;
  for (let pos = offset; pos < totalSize; pos += chunkSize) {
    const len = Math.min(chunkSize, totalSize - pos);
    const slice = readExact(pack, len, pos);
    if (!slice) {
      return null;
    }
    for (let i = 0; i < slice.byteLength; i += 1) {
      if (slice[i] !== 0) {
        return false;
      }
    }
  }
  return true;
}

function verifyBodyCrc(
  pack: SyncAccessHandleLike,
  metaBytes: Uint8Array,
  keyBytes: Uint8Array,
  valOffset: number,
  valLen: number,
  expectedCrc: number,
): "ok" | "short-read" | "crc-mismatch" {
  let crc = 0xffffffff;
  crc = updateCrc32(crc, metaBytes);
  crc = updateCrc32(crc, keyBytes);
  const chunkSize = 256 * 1024;
  for (let remaining = valLen, pos = valOffset; remaining > 0; ) {
    const len = Math.min(chunkSize, remaining);
    const chunk = readExact(pack, len, pos);
    if (!chunk) {
      return "short-read";
    }
    crc = updateCrc32(crc, chunk);
    pos += len;
    remaining -= len;
  }
  return (crc ^ 0xffffffff) >>> 0 === expectedCrc ? "ok" : "crc-mismatch";
}

interface DecodedRecordHeader {
  readonly op: typeof OP_PUT | typeof OP_DEL;
  readonly keyLen: number;
  readonly valLen: number;
  readonly expectedCrc: number;
  readonly recordSize: number;
  readonly metaBytes: Uint8Array;
}

type HeaderScanOutcome =
  | { readonly kind: "header"; readonly header: DecodedRecordHeader }
  | { readonly kind: "torn-tail" }
  | { readonly kind: "corrupt"; readonly reason: string };

function classifyInvalidMagic(
  pack: SyncAccessHandleLike,
  magic: number,
  offset: number,
  totalSize: number,
): HeaderScanOutcome {
  if (magic === 0) {
    const zeroTail = isAllZeroRemainder(pack, offset, totalSize);
    if (zeroTail === null) {
      return { kind: "corrupt", reason: "short read while checking tail" };
    }
    if (zeroTail) {
      return { kind: "torn-tail" };
    }
  }
  return { kind: "corrupt", reason: "invalid record magic" };
}

function parseRecordHeader(
  pack: SyncAccessHandleLike,
  offset: number,
  totalSize: number,
): HeaderScanOutcome {
  if (offset + RECORD_HEADER_BYTES + RECORD_TAIL_BYTES > totalSize) {
    return { kind: "torn-tail" };
  }
  const header = readExact(pack, RECORD_HEADER_BYTES, offset);
  if (!header) {
    return { kind: "corrupt", reason: "short read while scanning header" };
  }
  const view = new DataView(
    header.buffer,
    header.byteOffset,
    header.byteLength,
  );
  const magic = view.getUint32(0, false);
  if (magic !== MAGIC_HEADER) {
    return classifyInvalidMagic(pack, magic, offset, totalSize);
  }
  const op = view.getUint8(4);
  const keyLen = view.getUint32(5, false);
  const valLen = view.getUint32(9, false);
  const typedOp =
    op === OP_PUT && valLen <= MAX_BLOB_BYTES
      ? OP_PUT
      : op === OP_DEL && valLen === 0
        ? OP_DEL
        : null;
  if (typedOp === null || keyLen === 0 || keyLen > MAX_KEY_BYTES) {
    return { kind: "corrupt", reason: "invalid record opcode or lengths" };
  }
  const recordSize = RECORD_HEADER_BYTES + keyLen + valLen + RECORD_TAIL_BYTES;
  if (offset + recordSize > totalSize) {
    return { kind: "torn-tail" };
  }
  return {
    header: {
      expectedCrc: view.getUint32(13, false),
      keyLen,
      metaBytes: header.subarray(4, 13),
      op: typedOp,
      recordSize,
      valLen,
    },
    kind: "header",
  };
}

function verifyRecordBodyAndKey(
  pack: SyncAccessHandleLike,
  offset: number,
  totalSize: number,
  hdr: DecodedRecordHeader,
): PackRecordScanOutcome {
  const tail = readExact(
    pack,
    RECORD_TAIL_BYTES,
    offset + hdr.recordSize - RECORD_TAIL_BYTES,
  );
  if (!tail) {
    return { kind: "corrupt", reason: "short read while scanning tail" };
  }
  const tailView = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
  if (tailView.getUint32(0, false) !== MAGIC_TAIL) {
    return offset + hdr.recordSize === totalSize
      ? { kind: "torn-tail" }
      : { kind: "corrupt", reason: "invalid mid-file record tail magic" };
  }
  const keyBytes = readExact(pack, hdr.keyLen, offset + RECORD_HEADER_BYTES);
  if (!keyBytes) {
    return { kind: "corrupt", reason: "short read while scanning key" };
  }
  const crcCheck = verifyBodyCrc(
    pack,
    hdr.metaBytes,
    keyBytes,
    offset + RECORD_HEADER_BYTES + hdr.keyLen,
    hdr.valLen,
    hdr.expectedCrc,
  );
  if (crcCheck === "short-read") {
    return { kind: "corrupt", reason: "short read while verifying record CRC" };
  }
  if (crcCheck === "crc-mismatch") {
    return { kind: "corrupt", reason: "record CRC-32 checksum mismatch" };
  }
  try {
    return {
      kind: "record",
      record: {
        key: utf8Decoder.decode(keyBytes),
        keyLen: hdr.keyLen,
        op: hdr.op,
        recordSize: hdr.recordSize,
        valLen: hdr.valLen,
      },
    };
  } catch {
    return { kind: "corrupt", reason: "invalid UTF-8 record key" };
  }
}

function inspectSinglePackRecord(
  pack: SyncAccessHandleLike,
  offset: number,
  totalSize: number,
): PackRecordScanOutcome {
  const headerOutcome = parseRecordHeader(pack, offset, totalSize);
  if (headerOutcome.kind !== "header") {
    return headerOutcome;
  }
  return verifyRecordBodyAndKey(pack, offset, totalSize, headerOutcome.header);
}

export function scanPackIntoIndex(
  pack: SyncAccessHandleLike,
  index: Map<string, BlobSlot>,
): {
  readonly validEnd: number;
  readonly liveBytes: number;
  readonly deadBytes: number;
} {
  index.clear();
  const totalSize = pack.getSize();
  let offset = 0;
  let liveBytes = 0;
  let deadBytes = 0;

  while (offset < totalSize) {
    const outcome = inspectSinglePackRecord(pack, offset, totalSize);
    if (outcome.kind === "corrupt") {
      throw new Error(
        `OPFS SAHPool blob pack corruption at offset ${offset}: ${outcome.reason}.`,
      );
    }
    if (outcome.kind === "torn-tail") {
      break;
    }
    const rec = outcome.record;
    const prev = index.get(rec.key);
    if (prev) {
      liveBytes -= prev.recordSize;
      deadBytes += prev.recordSize;
    }
    if (rec.op === OP_PUT) {
      index.set(rec.key, {
        keyBytesLength: rec.keyLen,
        recordSize: rec.recordSize,
        valueLength: rec.valLen,
        valueOffset: offset + RECORD_HEADER_BYTES + rec.keyLen,
      });
      liveBytes += rec.recordSize;
    } else {
      index.delete(rec.key);
      deadBytes += rec.recordSize;
    }
    offset += rec.recordSize;
  }

  if (offset < totalSize) {
    pack.truncate(offset);
    pack.flush();
  }
  return { deadBytes, liveBytes, validEnd: offset };
}
