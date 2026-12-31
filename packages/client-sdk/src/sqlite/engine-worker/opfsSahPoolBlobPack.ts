import {
  type BlobSlot,
  computeBytesCrc32,
  encodeRecordFrame,
  encodeStorageKey,
  MAX_BLOB_BYTES,
  OP_DEL,
  OP_PUT,
  RECORD_HEADER_BYTES,
  readExact,
  type SyncAccessHandleLike,
  scanPackIntoIndex,
  utf8Encoder,
  writeAll,
} from "./opfsSahPoolBlobFrame";
import type {
  ClearableEngineBlobStore,
  ClosableEngineBlobStore,
} from "./protocol/coLocatedRustEngineProtocol";

export type { SyncAccessHandleLike } from "./opfsSahPoolBlobFrame";

export interface OpfsSahPoolBlobStore
  extends ClearableEngineBlobStore,
    ClosableEngineBlobStore {
  readonly scopeKey: string;
  readonly isClosed: boolean;
  compact(): void;
  close(): void;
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

const DEFAULT_COMPACT_THRESHOLD_BYTES = 4 * 1024 * 1024;
const ACTIVE_MAGIC_V2 = new Uint8Array([0x54, 0x4c, 0x42, 0x32]); // "TLB2"
const ACTIVE_FILE_BYTES = 5;

function readActiveSlot(activeHandle: SyncAccessHandleLike): 0 | 1 {
  const size = activeHandle.getSize();
  if (size === 0) {
    return 0;
  }
  if (size < ACTIVE_FILE_BYTES) {
    const partial = readExact(activeHandle, size, 0);
    if (partial === null) {
      throw new Error("OPFS SAHPool blob store short read on blobs.active.");
    }
    const isTornV2Prefix = partial.every(
      (b, idx) => b === ACTIVE_MAGIC_V2[idx],
    );
    if (isTornV2Prefix) {
      return 0;
    }
    throw new Error(
      `Unsupported OPFS SAHPool blob store active marker size (${size} bytes; expected ${ACTIVE_FILE_BYTES}).`,
    );
  }
  if (size > ACTIVE_FILE_BYTES) {
    throw new Error(
      `Unsupported OPFS SAHPool blob store active marker size (${size} bytes; expected ${ACTIVE_FILE_BYTES}).`,
    );
  }
  const bytes = readExact(activeHandle, ACTIVE_FILE_BYTES, 0);
  if (bytes === null) {
    throw new Error("OPFS SAHPool blob store short read on blobs.active.");
  }
  for (let i = 0; i < ACTIVE_MAGIC_V2.byteLength; i += 1) {
    if (bytes[i] !== ACTIVE_MAGIC_V2[i]) {
      throw new Error(
        "Unsupported OPFS SAHPool blob store format version in blobs.active.",
      );
    }
  }
  const slot = bytes[4];
  if (slot !== 0 && slot !== 1) {
    throw new Error(`Invalid OPFS SAHPool blob active slot value (${slot}).`);
  }
  return slot;
}

function writeActiveSlot(
  activeHandle: SyncAccessHandleLike,
  slot: 0 | 1,
): void {
  const buf = new Uint8Array(ACTIVE_FILE_BYTES);
  buf.set(ACTIVE_MAGIC_V2, 0);
  buf[4] = slot;
  writeAll(activeHandle, buf, 0);
  activeHandle.truncate(ACTIVE_FILE_BYTES);
  activeHandle.flush();
}

function readAndVerifySlotValue(
  pack: SyncAccessHandleLike,
  storageKey: string,
  slot: BlobSlot,
  context: string,
): Uint8Array {
  if (slot.valueLength === 0) {
    return new Uint8Array(0);
  }
  const data = readExact(pack, slot.valueLength, slot.valueOffset);
  if (data === null) {
    throw new Error(
      `OPFS SAHPool blob store short read ${context} for '${storageKey}'.`,
    );
  }
  if (computeBytesCrc32(data) !== slot.bodyCrc32) {
    throw new Error(
      `OPFS SAHPool blob store body CRC-32 checksum mismatch ${context} for '${storageKey}'.`,
    );
  }
  return data;
}

class OpfsSahPoolBlobPackImpl implements OpfsSahPoolBlobStore {
  private readonly compactThresholdBytes: number;
  private readonly packs: readonly [SyncAccessHandleLike, SyncAccessHandleLike];
  private readonly index = new Map<string, BlobSlot>();
  private activeSlot: 0 | 1;
  private writeCursor: number;
  private liveBytes: number;
  private deadBytes: number;
  private nextAutoCompactDeadBytes: number;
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
    this.nextAutoCompactDeadBytes = this.compactThresholdBytes;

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
    return readAndVerifySlotValue(
      this.packs[this.activeSlot],
      storageKey,
      slot,
      "on readBlob",
    );
  }

  writeBlob(storageKey: string, bytes: Uint8Array): void {
    this.assertOpen();
    if (bytes.byteLength > MAX_BLOB_BYTES) {
      throw new Error(
        `OPFS blob payload (${bytes.byteLength} bytes) exceeds ${MAX_BLOB_BYTES}-byte limit.`,
      );
    }
    const keyBytes = encodeStorageKey(storageKey);
    const { bodyCrc32, frame } = encodeRecordFrame(OP_PUT, keyBytes, bytes);
    const startOffset = this.appendFrameSafely(frame);
    const prev = this.index.get(storageKey);
    if (prev) {
      this.liveBytes -= prev.recordSize;
      this.deadBytes += prev.recordSize;
    }
    this.index.set(storageKey, {
      bodyCrc32,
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
    const { frame } = encodeRecordFrame(OP_DEL, keyBytes, new Uint8Array(0));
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
        const valueBytes = readAndVerifySlotValue(
          sourcePack,
          key,
          slot,
          "during compaction",
        );
        const { bodyCrc32, frame } = encodeRecordFrame(
          OP_PUT,
          keyBytes,
          valueBytes,
        );
        writeAll(targetPack, frame, nextCursor);
        nextIndex.set(key, {
          bodyCrc32,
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
    this.nextAutoCompactDeadBytes = this.compactThresholdBytes;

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
    this.nextAutoCompactDeadBytes = this.compactThresholdBytes;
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
      this.deadBytes >= this.nextAutoCompactDeadBytes &&
      this.deadBytes >= this.liveBytes
    ) {
      try {
        this.compact();
      } catch {
        // Back off automatic compaction after a failure so repeated writes do
        // not re-scan all live blobs on every call; explicit compact() still runs.
        this.nextAutoCompactDeadBytes = Math.max(
          this.deadBytes * 2,
          this.deadBytes + this.compactThresholdBytes,
        );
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
