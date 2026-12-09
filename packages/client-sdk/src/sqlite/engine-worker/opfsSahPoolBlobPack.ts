import type {
  ClearableEngineBlobStore,
  ClosableEngineBlobStore,
} from "./coLocatedRustEngineProtocol";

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

export interface OpfsSahPoolBlobStore
  extends ClearableEngineBlobStore,
    ClosableEngineBlobStore {
  readonly scopeKey: string;
  readonly isClosed: boolean;
  compact(): void;
  close(): void;
}

interface BlobSlot {
  readonly keyBytesLength: number;
  readonly valueOffset: number;
  readonly valueLength: number;
  readonly recordSize: number;
}

export interface OpfsSahPoolBlobPackOptions {
  /** Dead-byte threshold before synchronous dual-pack compaction runs (default 4 MiB). */
  readonly compactThresholdBytes?: number;
}

interface PackHandles {
  readonly active: SyncAccessHandleLike;
  readonly pack0: SyncAccessHandleLike;
  readonly pack1: SyncAccessHandleLike;
}

interface ParsedPackRecord {
  readonly op: typeof OP_PUT | typeof OP_DEL;
  readonly key: string;
  readonly keyLen: number;
  readonly valLen: number;
  readonly recordSize: number;
}

const MAGIC_HEADER = 0x544c4250; // "TLBP"
const MAGIC_TAIL = 0x50424c54; // "PBLT"
const OP_PUT = 1;
const OP_DEL = 2;
const RECORD_HEADER_BYTES = 13; // 4 magic + 1 op + 4 keyLen + 4 valLen
const RECORD_TAIL_BYTES = 4; // 4 tailMagic
const MAX_KEY_BYTES = 1024;
const MAX_BLOB_BYTES = 256 * 1024 * 1024;
const DEFAULT_COMPACT_THRESHOLD_BYTES = 4 * 1024 * 1024;

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

function readExact(
  handle: SyncAccessHandleLike,
  length: number,
  at: number,
): Uint8Array | null {
  const buf = new Uint8Array(length);
  const read = handle.read(buf, { at });
  return read === length ? buf : null;
}

function writeAll(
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

function encodeRecordFrame(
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
  frame.set(keyBytes, RECORD_HEADER_BYTES);
  if (valueBytes.byteLength > 0) {
    frame.set(valueBytes, RECORD_HEADER_BYTES + keyBytes.byteLength);
  }
  view.setUint32(total - RECORD_TAIL_BYTES, MAGIC_TAIL, false);
  return frame;
}

function encodeStorageKey(storageKey: string): Uint8Array {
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

function readActiveSlot(activeHandle: SyncAccessHandleLike): 0 | 1 {
  if (activeHandle.getSize() < 1) {
    return 0;
  }
  const byte = readExact(activeHandle, 1, 0);
  return byte?.[0] === 1 ? 1 : 0;
}

function writeActiveSlot(
  activeHandle: SyncAccessHandleLike,
  slot: 0 | 1,
): void {
  writeAll(activeHandle, new Uint8Array([slot]), 0);
  activeHandle.truncate(1);
  activeHandle.flush();
}

function readSinglePackRecord(
  pack: SyncAccessHandleLike,
  offset: number,
  totalSize: number,
): ParsedPackRecord | null {
  const header = readExact(pack, RECORD_HEADER_BYTES, offset);
  if (!header) {
    return null;
  }
  const view = new DataView(
    header.buffer,
    header.byteOffset,
    header.byteLength,
  );
  if (view.getUint32(0, false) !== MAGIC_HEADER) {
    return null;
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
    return null;
  }
  const recordSize = RECORD_HEADER_BYTES + keyLen + valLen + RECORD_TAIL_BYTES;
  if (offset + recordSize > totalSize) {
    return null;
  }
  const tail = readExact(
    pack,
    RECORD_TAIL_BYTES,
    offset + recordSize - RECORD_TAIL_BYTES,
  );
  if (!tail) {
    return null;
  }
  const tailView = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
  if (tailView.getUint32(0, false) !== MAGIC_TAIL) {
    return null;
  }
  const keyBytes = readExact(pack, keyLen, offset + RECORD_HEADER_BYTES);
  if (!keyBytes) {
    return null;
  }
  try {
    return {
      key: utf8Decoder.decode(keyBytes),
      keyLen,
      op: typedOp,
      recordSize,
      valLen,
    };
  } catch {
    return null;
  }
}

function scanPackIntoIndex(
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

  while (offset + RECORD_HEADER_BYTES + RECORD_TAIL_BYTES <= totalSize) {
    const rec = readSinglePackRecord(pack, offset, totalSize);
    if (!rec) {
      break;
    }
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

class OpfsSahPoolBlobPackImpl implements OpfsSahPoolBlobStore {
  private readonly compactThresholdBytes: number;
  private readonly packs: readonly [SyncAccessHandleLike, SyncAccessHandleLike];
  private readonly index = new Map<string, BlobSlot>();
  private activeSlot: 0 | 1;
  private writeCursor: number;
  private liveBytes: number;
  private deadBytes: number;
  private closed = false;

  constructor(
    readonly scopeKey: string,
    private readonly handles: PackHandles,
    options: OpfsSahPoolBlobPackOptions,
  ) {
    this.compactThresholdBytes =
      typeof options.compactThresholdBytes === "number" &&
      Number.isFinite(options.compactThresholdBytes) &&
      options.compactThresholdBytes > 0
        ? options.compactThresholdBytes
        : DEFAULT_COMPACT_THRESHOLD_BYTES;
    this.packs = [handles.pack0, handles.pack1];
    this.activeSlot = readActiveSlot(handles.active);
    const initial = scanPackIntoIndex(this.packs[this.activeSlot], this.index);
    this.writeCursor = initial.validEnd;
    this.liveBytes = initial.liveBytes;
    this.deadBytes = initial.deadBytes;

    const inactive = this.packs[this.activeSlot === 0 ? 1 : 0];
    if (inactive.getSize() > 0) {
      inactive.truncate(0);
      inactive.flush();
    }
  }

  get isClosed(): boolean {
    return this.closed;
  }

  readBlob(storageKey: string): Uint8Array | null {
    this.assertOpen();
    const slot = this.index.get(storageKey);
    if (!slot) {
      return null;
    }
    if (slot.valueLength === 0) {
      return new Uint8Array(0);
    }
    const data = readExact(
      this.packs[this.activeSlot],
      slot.valueLength,
      slot.valueOffset,
    );
    if (data === null) {
      throw new Error(
        `OPFS SAHPool blob store short read for '${storageKey}'.`,
      );
    }
    return data;
  }

  writeBlob(storageKey: string, bytes: Uint8Array): void {
    this.assertOpen();
    if (bytes.byteLength > MAX_BLOB_BYTES) {
      throw new Error(
        `OPFS blob payload (${bytes.byteLength} bytes) exceeds ${MAX_BLOB_BYTES}-byte limit.`,
      );
    }
    const keyBytes = encodeStorageKey(storageKey);
    const frame = encodeRecordFrame(OP_PUT, keyBytes, bytes);
    const startOffset = this.appendFrameSafely(frame);
    const prev = this.index.get(storageKey);
    if (prev) {
      this.liveBytes -= prev.recordSize;
      this.deadBytes += prev.recordSize;
    }
    this.index.set(storageKey, {
      keyBytesLength: keyBytes.byteLength,
      recordSize: frame.byteLength,
      valueLength: bytes.byteLength,
      valueOffset: startOffset + RECORD_HEADER_BYTES + keyBytes.byteLength,
    });
    this.liveBytes += frame.byteLength;
    this.maybeCompact();
  }

  deleteBlob(storageKey: string): void {
    this.assertOpen();
    const prev = this.index.get(storageKey);
    if (!prev) {
      return;
    }
    const keyBytes = encodeStorageKey(storageKey);
    const frame = encodeRecordFrame(OP_DEL, keyBytes, new Uint8Array(0));
    this.appendFrameSafely(frame);
    this.index.delete(storageKey);
    this.liveBytes -= prev.recordSize;
    this.deadBytes += prev.recordSize + frame.byteLength;
    this.maybeCompact();
  }

  compact(): void {
    this.assertOpen();
    const targetSlot: 0 | 1 = this.activeSlot === 0 ? 1 : 0;
    const sourcePack = this.packs[this.activeSlot];
    const targetPack = this.packs[targetSlot];
    const nextIndex = new Map<string, BlobSlot>();
    let nextCursor = 0;

    targetPack.truncate(0);
    try {
      for (const [key, slot] of this.index) {
        const keyBytes = utf8Encoder.encode(key);
        const valueBytes =
          slot.valueLength === 0
            ? new Uint8Array(0)
            : readExact(sourcePack, slot.valueLength, slot.valueOffset);
        if (valueBytes === null) {
          throw new Error(
            `OPFS SAHPool blob store short read during compaction for '${key}'.`,
          );
        }
        const frame = encodeRecordFrame(OP_PUT, keyBytes, valueBytes);
        writeAll(targetPack, frame, nextCursor);
        nextIndex.set(key, {
          keyBytesLength: keyBytes.byteLength,
          recordSize: frame.byteLength,
          valueLength: valueBytes.byteLength,
          valueOffset: nextCursor + RECORD_HEADER_BYTES + keyBytes.byteLength,
        });
        nextCursor += frame.byteLength;
      }
      targetPack.truncate(nextCursor);
      targetPack.flush();
      writeActiveSlot(this.handles.active, targetSlot);
    } catch (error: unknown) {
      try {
        targetPack.truncate(0);
        targetPack.flush();
      } catch {
        // Best-effort cleanup of incomplete target pack.
      }
      throw error;
    }

    this.activeSlot = targetSlot;
    this.index.clear();
    for (const [k, v] of nextIndex) {
      this.index.set(k, v);
    }
    this.writeCursor = nextCursor;
    this.liveBytes = nextCursor;
    this.deadBytes = 0;

    sourcePack.truncate(0);
    sourcePack.flush();
  }

  clear(): void {
    this.assertOpen();
    this.packs[0].truncate(0);
    this.packs[0].flush();
    this.packs[1].truncate(0);
    this.packs[1].flush();
    writeActiveSlot(this.handles.active, 0);
    this.activeSlot = 0;
    this.index.clear();
    this.writeCursor = 0;
    this.liveBytes = 0;
    this.deadBytes = 0;
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.index.clear();
    for (const h of [
      this.handles.active,
      this.handles.pack0,
      this.handles.pack1,
    ]) {
      try {
        h.close();
      } catch {
        // Best-effort close on teardown.
      }
    }
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error("OPFS SAHPool blob store is closed.");
    }
  }

  private appendFrameSafely(frame: Uint8Array): number {
    const pack = this.packs[this.activeSlot];
    const startOffset = this.writeCursor;
    try {
      writeAll(pack, frame, startOffset);
      pack.flush();
      this.writeCursor = startOffset + frame.byteLength;
      return startOffset;
    } catch (error: unknown) {
      try {
        pack.truncate(startOffset);
        pack.flush();
      } catch {
        // Best-effort rollback of partial append.
      }
      throw error;
    }
  }

  private maybeCompact(): void {
    if (
      this.deadBytes >= this.compactThresholdBytes &&
      this.deadBytes >= this.liveBytes
    ) {
      try {
        this.compact();
      } catch {
        // Background compaction is best-effort; the triggering write/delete is already durable.
      }
    }
  }
}

/**
 * Crash-safe, 100% synchronous dual-pack blob store over three pre-opened
 * `FileSystemSyncAccessHandle`s (`blobs.active`, `blobs-0.pack`, `blobs-1.pack`).
 */
export function createOpfsSahPoolBlobPack(
  scopeKey: string,
  handles: PackHandles,
  options: OpfsSahPoolBlobPackOptions = {},
): OpfsSahPoolBlobStore {
  return new OpfsSahPoolBlobPackImpl(scopeKey, handles, options);
}
