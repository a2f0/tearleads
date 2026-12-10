import type {
  BlobByteSource,
  BlobBytes,
  BlobStore,
} from "@tearleads/client-sdk";
import {
  ELECTROBUN_BLOB_KEY_HEADER,
  ELECTROBUN_BLOB_NAMESPACE_HEADER,
  ELECTROBUN_BLOB_UPLOAD_ID_HEADER,
  ELECTROBUN_NATIVE_BLOB_DELETE_PATH,
  ELECTROBUN_NATIVE_BLOB_READ_PATH,
  ELECTROBUN_NATIVE_BLOB_STAT_PATH,
  ELECTROBUN_NATIVE_BLOB_WRITE_ABORT_PATH,
  ELECTROBUN_NATIVE_BLOB_WRITE_BEGIN_PATH,
  ELECTROBUN_NATIVE_BLOB_WRITE_CHUNK_PATH,
  ELECTROBUN_NATIVE_BLOB_WRITE_COMMIT_PATH,
  ELECTROBUN_NATIVE_BLOB_WRITE_PATH,
} from "../nativeBridgeProtocol";
import type { ElectrobunNativeBridgeClient } from "./nativeBridgeClient";

const SINGLE_SHOT_WRITE_LIMIT = 4 * 1024 * 1024;
const STREAM_WRITE_CHUNK_SIZE = 2 * 1024 * 1024;

async function readAllSourceBytes(source: BlobByteSource): Promise<BlobBytes> {
  if (source.byteLength === 0) {
    return new Uint8Array(0);
  }
  const output = new Uint8Array(source.byteLength);
  for (let offset = 0; offset < source.byteLength; ) {
    const byteLength = Math.min(
      STREAM_WRITE_CHUNK_SIZE,
      source.byteLength - offset,
    );
    const chunk = await source.read(offset, byteLength);
    if (chunk.byteLength !== byteLength) {
      throw new Error("Blob byte source returned an incomplete read.");
    }
    output.set(chunk, offset);
    offset += byteLength;
  }
  return output;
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

async function writeSingleShot(
  bridge: ElectrobunNativeBridgeClient,
  namespace: string,
  storageKey: string,
  bytes: BlobBytes,
  assertCurrent?: () => void,
): Promise<void> {
  assertCurrent?.();
  await bridge.postBinary(
    ELECTROBUN_NATIVE_BLOB_WRITE_PATH,
    {
      [ELECTROBUN_BLOB_KEY_HEADER]: encodeURIComponent(storageKey),
      [ELECTROBUN_BLOB_NAMESPACE_HEADER]: encodeURIComponent(namespace),
    },
    bytes,
  );
}

async function writeStreaming(
  bridge: ElectrobunNativeBridgeClient,
  namespace: string,
  storageKey: string,
  source: BlobByteSource,
  assertCurrent?: () => void,
): Promise<void> {
  assertCurrent?.();
  const uploadId = parseUploadId(
    await bridge.postJson(ELECTROBUN_NATIVE_BLOB_WRITE_BEGIN_PATH, {
      namespace,
      storageKey,
    }),
  );
  try {
    for (let offset = 0; offset < source.byteLength; ) {
      const byteLength = Math.min(
        STREAM_WRITE_CHUNK_SIZE,
        source.byteLength - offset,
      );
      const chunk = await source.read(offset, byteLength);
      if (chunk.byteLength !== byteLength) {
        throw new Error("Blob byte source returned an incomplete chunk.");
      }
      assertCurrent?.();
      await bridge.postBinary(
        ELECTROBUN_NATIVE_BLOB_WRITE_CHUNK_PATH,
        { [ELECTROBUN_BLOB_UPLOAD_ID_HEADER]: uploadId },
        chunk,
      );
      offset += byteLength;
    }
    assertCurrent?.();
    await bridge.postJsonNoContent(ELECTROBUN_NATIVE_BLOB_WRITE_COMMIT_PATH, {
      uploadId,
    });
  } catch (error) {
    await bridge
      .postJsonNoContent(ELECTROBUN_NATIVE_BLOB_WRITE_ABORT_PATH, { uploadId })
      .catch(() => undefined);
    throw error;
  }
}

/**
 * Raw persistent `BlobStore` backed by atomic disk files under Electrobun's
 * `Utils.paths.userData/native-blobs`. Passed as `createBackingBlobStore` so
 * `TearleadsProvider` wraps every payload in local-keyring AES-256-GCM.
 */
export function createElectrobunNativeBlobStore(
  bridge: ElectrobunNativeBridgeClient,
  namespace: string,
): BlobStore {
  async function openByteSource(
    storageKey: string,
  ): Promise<BlobByteSource | null> {
    const stat = parseStatResponse(
      await bridge.postJson(ELECTROBUN_NATIVE_BLOB_STAT_PATH, {
        namespace,
        storageKey,
      }),
    );
    if (!stat.exists) {
      return null;
    }
    const totalByteLength = stat.byteLength;
    return {
      byteLength: totalByteLength,
      async read(offset, byteLength) {
        assertReadRange(totalByteLength, offset, byteLength);
        if (byteLength === 0) {
          return new Uint8Array(0);
        }
        const result = await bridge.postJsonForBytes(
          ELECTROBUN_NATIVE_BLOB_READ_PATH,
          { byteLength, namespace, offset, storageKey },
        );
        if (!result || result.bytes.byteLength !== byteLength) {
          throw new Error("Native blob store returned an incomplete read.");
        }
        return result.bytes;
      },
    };
  }

  return {
    async deleteBytes(storageKey, assertCurrent) {
      assertCurrent?.();
      await bridge.postJsonNoContent(ELECTROBUN_NATIVE_BLOB_DELETE_PATH, {
        namespace,
        storageKey,
      });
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
          bridge,
          namespace,
          storageKey,
          bytes,
          assertCurrent,
        );
        return;
      }
      await writeStreaming(
        bridge,
        namespace,
        storageKey,
        source,
        assertCurrent,
      );
    },
    async writeBytes(storageKey, bytes, assertCurrent) {
      if (bytes.byteLength <= SINGLE_SHOT_WRITE_LIMIT) {
        await writeSingleShot(
          bridge,
          namespace,
          storageKey,
          bytes,
          assertCurrent,
        );
        return;
      }
      await writeStreaming(
        bridge,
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
