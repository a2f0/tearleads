import type {
  BlobByteSource,
  BlobBytes,
  BlobStore,
} from "@tearleads/client-sdk";
import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import type { TearleadsEnginePlugin } from "./tearleadsEnginePlugin";

const SINGLE_SHOT_WRITE_LIMIT = 2 * 1024 * 1024;
const STREAM_CHUNK_SIZE = 1 * 1024 * 1024;

function decodeBase64ToArrayBufferBytes(encoded: string): BlobBytes {
  const decoded = base64ToBytes(encoded);
  return new Uint8Array(decoded);
}

function assertReadRange(
  totalByteLength: number,
  offset: number,
  byteLength: number,
): void {
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isSafeInteger(byteLength) ||
    byteLength < 0
  ) {
    throw new Error(
      "Blob byte source read must use non-negative safe integers.",
    );
  }
  if (offset + byteLength > totalByteLength) {
    throw new Error("Blob byte source read exceeds the source length.");
  }
}

function parseStatResponse(value: unknown): {
  readonly byteLength: number;
  readonly exists: boolean;
} {
  if (typeof value !== "object" || value === null) {
    throw new Error("Native blob stat returned a malformed response.");
  }
  const exists = Reflect.get(value, "exists");
  const byteLength = Reflect.get(value, "byteLength");
  if (
    typeof exists !== "boolean" ||
    typeof byteLength !== "number" ||
    !Number.isSafeInteger(byteLength) ||
    byteLength < 0
  ) {
    throw new Error("Native blob stat returned invalid metadata.");
  }
  return { byteLength, exists };
}

function parseReadResponse(value: unknown): {
  readonly base64: string;
  readonly exists: boolean;
  readonly totalByteLength: number;
} {
  if (typeof value !== "object" || value === null) {
    throw new Error("Native blob read returned a malformed response.");
  }
  const exists = Reflect.get(value, "exists");
  const totalByteLength = Reflect.get(value, "totalByteLength");
  if (
    typeof exists !== "boolean" ||
    typeof totalByteLength !== "number" ||
    !Number.isSafeInteger(totalByteLength) ||
    totalByteLength < 0
  ) {
    throw new Error("Native blob read returned invalid metadata.");
  }
  if (!exists) {
    return { base64: "", exists: false, totalByteLength: 0 };
  }
  const base64 = Reflect.get(value, "base64");
  if (typeof base64 !== "string") {
    throw new Error("Native blob read omitted base64 payload.");
  }
  return { base64, exists: true, totalByteLength };
}

function parseUploadId(value: unknown): string {
  if (typeof value !== "object" || value === null) {
    throw new Error("Native blob write-begin returned a malformed response.");
  }
  const uploadId = Reflect.get(value, "uploadId");
  if (typeof uploadId !== "string" || uploadId.length === 0) {
    throw new Error("Native blob write-begin omitted uploadId.");
  }
  return uploadId;
}

async function readAllSourceBytes(source: BlobByteSource): Promise<BlobBytes> {
  if (source.byteLength === 0) {
    return new Uint8Array(0);
  }
  const output = new Uint8Array(source.byteLength);
  for (let offset = 0; offset < source.byteLength; ) {
    const byteLength = Math.min(STREAM_CHUNK_SIZE, source.byteLength - offset);
    const chunk = await source.read(offset, byteLength);
    if (chunk.byteLength !== byteLength) {
      throw new Error("Blob byte source returned an incomplete read.");
    }
    output.set(chunk, offset);
    offset += byteLength;
  }
  return output;
}

async function readNativeSliceChunked(
  plugin: TearleadsEnginePlugin,
  namespace: string,
  storageKey: string,
  expectedTotalByteLength: number,
  offset: number,
  byteLength: number,
): Promise<BlobBytes> {
  if (byteLength === 0) {
    return new Uint8Array(0);
  }
  if (byteLength <= STREAM_CHUNK_SIZE) {
    const parsed = parseReadResponse(
      await plugin.blobRead({ byteLength, namespace, offset, storageKey }),
    );
    if (!parsed.exists) {
      throw new Error("Native blob store returned missing file during read.");
    }
    if (parsed.totalByteLength !== expectedTotalByteLength) {
      throw new Error(
        "Native blob size changed concurrently during byte source read.",
      );
    }
    const bytes = decodeBase64ToArrayBufferBytes(parsed.base64);
    if (bytes.byteLength !== byteLength) {
      throw new Error("Native blob store returned an incomplete read.");
    }
    return bytes;
  }
  const output = new Uint8Array(byteLength);
  for (let cursor = 0; cursor < byteLength; ) {
    const chunkLength = Math.min(STREAM_CHUNK_SIZE, byteLength - cursor);
    const parsed = parseReadResponse(
      await plugin.blobRead({
        byteLength: chunkLength,
        namespace,
        offset: offset + cursor,
        storageKey,
      }),
    );
    if (!parsed.exists) {
      throw new Error("Native blob store returned missing file during read.");
    }
    if (parsed.totalByteLength !== expectedTotalByteLength) {
      throw new Error(
        "Native blob size changed concurrently during byte source read.",
      );
    }
    const chunk = decodeBase64ToArrayBufferBytes(parsed.base64);
    if (chunk.byteLength !== chunkLength) {
      throw new Error("Native blob store returned an incomplete read.");
    }
    output.set(chunk, cursor);
    cursor += chunkLength;
  }
  return output;
}

async function writeSingleShot(
  plugin: TearleadsEnginePlugin,
  namespace: string,
  storageKey: string,
  bytes: BlobBytes,
  assertCurrent?: () => void,
): Promise<void> {
  assertCurrent?.();
  await plugin.blobWrite({
    base64: bytesToBase64(bytes),
    namespace,
    storageKey,
  });
}

async function writeStreaming(
  plugin: TearleadsEnginePlugin,
  namespace: string,
  storageKey: string,
  source: BlobByteSource,
  assertCurrent?: () => void,
): Promise<void> {
  assertCurrent?.();
  const uploadId = parseUploadId(
    await plugin.blobWriteBegin({ namespace, storageKey }),
  );
  try {
    for (let offset = 0; offset < source.byteLength; ) {
      const byteLength = Math.min(
        STREAM_CHUNK_SIZE,
        source.byteLength - offset,
      );
      const chunk = await source.read(offset, byteLength);
      if (chunk.byteLength !== byteLength) {
        throw new Error("Blob byte source returned an incomplete chunk.");
      }
      assertCurrent?.();
      await plugin.blobWriteChunk({
        base64: bytesToBase64(chunk),
        uploadId,
      });
      offset += byteLength;
    }
    assertCurrent?.();
    await plugin.blobWriteCommit({ uploadId });
  } catch (error) {
    await plugin.blobWriteAbort({ uploadId }).catch(() => undefined);
    throw error;
  }
}

/**
 * Raw persistent `BlobStore` backed by the first-party native `TearleadsEngine`
 * Capacitor plugin (`Application Support/tearleads/blobs` on iOS,
 * `noBackupFilesDir/tearleads/blobs` on Android). Passed as
 * `createBackingBlobStore` so `TearleadsProvider` wraps every payload in
 * local-keyring AES-256-GCM while keeping PIN locking intact.
 */
export function createCapacitorNativeBlobStore(
  plugin: TearleadsEnginePlugin,
  namespace: string,
): BlobStore {
  async function openByteSource(
    storageKey: string,
  ): Promise<BlobByteSource | null> {
    const stat = parseStatResponse(
      await plugin.blobStat({ namespace, storageKey }),
    );
    if (!stat.exists) {
      return null;
    }
    const totalByteLength = stat.byteLength;
    return {
      byteLength: totalByteLength,
      async read(offset, byteLength) {
        assertReadRange(totalByteLength, offset, byteLength);
        return readNativeSliceChunked(
          plugin,
          namespace,
          storageKey,
          totalByteLength,
          offset,
          byteLength,
        );
      },
    };
  }

  return {
    async deleteBytes(storageKey, assertCurrent) {
      assertCurrent?.();
      await plugin.blobDelete({ namespace, storageKey });
    },
    openByteSource,
    async readBytes(storageKey) {
      const source = await openByteSource(storageKey);
      return source ? readAllSourceBytes(source) : null;
    },
    async writeByteSource(storageKey, source, assertCurrent) {
      if (source.byteLength <= SINGLE_SHOT_WRITE_LIMIT) {
        const bytes = await readAllSourceBytes(source);
        await writeSingleShot(
          plugin,
          namespace,
          storageKey,
          bytes,
          assertCurrent,
        );
        return;
      }
      await writeStreaming(
        plugin,
        namespace,
        storageKey,
        source,
        assertCurrent,
      );
    },
    async writeBytes(storageKey, bytes, assertCurrent) {
      if (bytes.byteLength <= SINGLE_SHOT_WRITE_LIMIT) {
        await writeSingleShot(
          plugin,
          namespace,
          storageKey,
          bytes,
          assertCurrent,
        );
        return;
      }
      await writeStreaming(
        plugin,
        namespace,
        storageKey,
        {
          byteLength: bytes.byteLength,
          async read(offset, byteLength) {
            assertReadRange(bytes.byteLength, offset, byteLength);
            return bytes.slice(offset, offset + byteLength);
          },
        },
        assertCurrent,
      );
    },
  };
}
