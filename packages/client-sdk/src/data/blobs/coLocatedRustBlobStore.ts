import {
  type BlobByteSource,
  type BlobBytes,
  type BlobStore,
  createBlobByteSource,
  readBlobByteSource,
} from "./blobContracts";

/**
 * Minimal structural port for executing encrypted blob commands against a
 * co-located Rust engine worker coordinator without coupling `data/blobs` to
 * `sqlite/engine-worker`.
 */
export interface CoLocatedRustBlobExecutor {
  execute(
    command:
      | { readonly method: "readBlob"; readonly storageKey: string }
      | {
          readonly method: "writeBlob";
          readonly storageKey: string;
          readonly bytes: Uint8Array;
        }
      | { readonly method: "deleteBlob"; readonly storageKey: string },
  ): Promise<
    | { readonly kind: "blobRead"; readonly bytes: Uint8Array | null }
    | { readonly kind: "blobWritten"; readonly byteLength: number }
    | { readonly kind: "blobDeleted" }
    | { readonly kind: string }
  >;
}

export interface CreateCoLocatedRustBlobStoreOptions {
  /**
   * Optional logical namespace prefixing storage keys inside the worker's
   * synchronous OPFS `FileSystemSyncAccessHandle` dual-pack store so multiple
   * SDK namespaces never collide with each other or un-namespaced keys.
   */
  readonly namespace?: string;
}

function toBlobBytes(bytes: Uint8Array): BlobBytes {
  if (
    bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
  ) {
    return new Uint8Array(bytes.buffer);
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

function qualifyStorageKey(
  namespace: string | undefined,
  storageKey: string,
): string {
  if (storageKey.length === 0) {
    throw new Error("Blob storageKey must not be empty.");
  }
  if (!namespace || namespace.length === 0) {
    return `r/${storageKey}`;
  }
  return `n/${encodeURIComponent(namespace)}/${storageKey}`;
}

/**
 * Adapts a co-located Rust engine coordinator to the SDK's {@link BlobStore}
 * contract. Every read, write, and delete runs synchronously inside the leader
 * Dedicated Worker over its v2 AES-256-GCM encrypted `FileSystemSyncAccessHandle`
 * dual-pack store — eliminating main-thread async OPFS `FileSystemWritableFileStream`
 * I/O (including on WebKit/WKWebView).
 *
 * Note: keys are tagged (`r/<key>` for root, `n/<namespace>/<key>` for
 * namespaced stores) so they do not mix with raw `writeBlob`/`readBlob` calls.
 * `openByteSource` and `writeByteSource` currently buffer the full blob across
 * the worker boundary until ranged worker streaming lands; returned buffers
 * avoid an extra copy when transferred whole.
 */
export function createCoLocatedRustBlobStore(
  coordinator: CoLocatedRustBlobExecutor,
  options: CreateCoLocatedRustBlobStoreOptions = {},
): BlobStore {
  const namespace = options.namespace;

  async function readBytes(storageKey: string): Promise<BlobBytes | null> {
    const payload = await coordinator.execute({
      method: "readBlob",
      storageKey: qualifyStorageKey(namespace, storageKey),
    });
    if (payload.kind !== "blobRead" || !("bytes" in payload)) {
      throw new Error(
        `Unexpected response kind "${payload.kind}" for readBlob.`,
      );
    }
    return payload.bytes === null ? null : toBlobBytes(payload.bytes);
  }

  async function writeBytes(
    storageKey: string,
    bytes: BlobBytes,
    assertCurrent?: () => void,
  ): Promise<void> {
    assertCurrent?.();
    const payload = await coordinator.execute({
      bytes,
      method: "writeBlob",
      storageKey: qualifyStorageKey(namespace, storageKey),
    });
    if (payload.kind !== "blobWritten") {
      throw new Error(
        `Unexpected response kind "${payload.kind}" for writeBlob.`,
      );
    }
  }

  async function openByteSource(
    storageKey: string,
  ): Promise<BlobByteSource | null> {
    const bytes = await readBytes(storageKey);
    return bytes === null ? null : createBlobByteSource(bytes);
  }

  async function writeByteSource(
    storageKey: string,
    source: BlobByteSource,
    assertCurrent?: () => void,
  ): Promise<void> {
    assertCurrent?.();
    const bytes = await readBlobByteSource(source);
    await writeBytes(storageKey, bytes, assertCurrent);
  }

  async function deleteBytes(
    storageKey: string,
    assertCurrent?: () => void,
  ): Promise<void> {
    assertCurrent?.();
    const payload = await coordinator.execute({
      method: "deleteBlob",
      storageKey: qualifyStorageKey(namespace, storageKey),
    });
    if (payload.kind !== "blobDeleted") {
      throw new Error(
        `Unexpected response kind "${payload.kind}" for deleteBlob.`,
      );
    }
  }

  return {
    deleteBytes,
    openByteSource,
    readBytes,
    writeBytes,
    writeByteSource,
  };
}
