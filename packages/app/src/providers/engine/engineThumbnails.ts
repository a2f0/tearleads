import type {
  BlobByteSource,
  BlobBytes,
  BlobInfoInput,
  BlobInfoList,
  BlobStore,
  BlobThumbnailSize,
  EngineClient,
  Thumbnails,
} from "@tearleads/client-sdk";
import type {
  EngineBlobsNeedingThumbnailsResult,
  EngineBlobThumbnailRecord,
} from "@tearleads/core/engine-wasm";

export interface EngineThumbnailService
  extends Pick<Thumbnails, "read" | "subscribeChanges"> {
  delete(storageKey: string): Promise<boolean>;
  getMetadata(storageKey: string): Promise<EngineBlobThumbnailRecord | null>;
  listCandidates(options?: {
    readonly after?: string | null;
    readonly limit?: number;
  }): Promise<EngineBlobsNeedingThumbnailsResult>;
  record(input: {
    readonly images?: ReadonlyArray<{
      readonly bytes: Uint8Array;
      readonly size: BlobThumbnailSize;
    }>;
    readonly mimeType: string | null;
    readonly status: EngineBlobThumbnailRecord["status"];
    readonly storageKey: string;
  }): Promise<EngineBlobThumbnailRecord | null>;
}

function toArrayBufferBytes(bytes: Uint8Array): BlobBytes {
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  copy.set(bytes);
  return copy;
}

// Rust `list_blobs_needing_thumbnails` selects only from the `attachments`
// table (never scanning raw blob store keys), so derived `${storageKey}@${size}`
// thumbnail blobs never show up as thumbnail candidates.
function engineBlobThumbnailStorageKey(
  storageKey: string,
  size: BlobThumbnailSize,
): string {
  return `${storageKey}@${size}`;
}

function createByteSourceFromBytes(bytes: BlobBytes): BlobByteSource {
  return {
    byteLength: bytes.byteLength,
    read: async (offset, length) =>
      toArrayBufferBytes(bytes.subarray(offset, offset + length)),
  };
}

async function readAllByteSource(source: BlobByteSource): Promise<BlobBytes> {
  return source.read(0, source.byteLength);
}

class EngineBackedBlobStore implements BlobStore {
  constructor(private readonly client: EngineClient) {}

  async deleteBytes(
    storageKey: string,
    assertCurrent?: () => void,
  ): Promise<void> {
    assertCurrent?.();
    await this.client.dispatch({ method: "deleteBlob", storageKey });
  }

  async openByteSource(storageKey: string): Promise<BlobByteSource | null> {
    const bytes = await this.readBytes(storageKey);
    return bytes ? createByteSourceFromBytes(bytes) : null;
  }

  async readBytes(storageKey: string): Promise<BlobBytes | null> {
    const response = await this.client.dispatch({
      method: "readBlob",
      storageKey,
    });
    if (response.kind !== "blobRead" || !response.bytes) {
      return null;
    }
    return toArrayBufferBytes(response.bytes);
  }

  async writeByteSource(
    storageKey: string,
    source: BlobByteSource,
    assertCurrent?: () => void,
  ): Promise<void> {
    const bytes = await readAllByteSource(source);
    await this.writeBytes(storageKey, bytes, assertCurrent);
  }

  async writeBytes(
    storageKey: string,
    bytes: BlobBytes,
    assertCurrent?: () => void,
  ): Promise<void> {
    assertCurrent?.();
    await this.client.dispatch({ bytes, method: "writeBlob", storageKey });
  }
}

class EngineBackedThumbnails implements EngineThumbnailService {
  private readonly listeners = new Set<(storageKey: string | null) => void>();

  constructor(private readonly client: EngineClient) {}

  private notify(storageKey: string | null): void {
    for (const listener of Array.from(this.listeners)) {
      try {
        listener(storageKey);
      } catch {
        // Subscriber errors must not starve sibling listeners.
      }
    }
  }

  async getMetadata(
    storageKey: string,
  ): Promise<EngineBlobThumbnailRecord | null> {
    const response = await this.client.dispatch({
      method: "getBlobThumbnail",
      storageKey,
    });
    return response.kind === "blobThumbnail" ? response.thumbnail : null;
  }

  async read(
    storageKey: string,
    size: BlobThumbnailSize,
  ): Promise<{ readonly bytes: BlobBytes; readonly mimeType: string } | null> {
    const metadata = await this.getMetadata(storageKey);
    if (metadata?.status !== "ready" || !metadata.mimeType) {
      return null;
    }
    const blobRes = await this.client.dispatch({
      method: "readBlob",
      storageKey: engineBlobThumbnailStorageKey(storageKey, size),
    });
    if (blobRes.kind !== "blobRead" || !blobRes.bytes) {
      return null;
    }
    return {
      bytes: toArrayBufferBytes(blobRes.bytes),
      mimeType: metadata.mimeType,
    };
  }

  async record(input: {
    readonly images?: ReadonlyArray<{
      readonly bytes: Uint8Array;
      readonly size: BlobThumbnailSize;
    }>;
    readonly mimeType: string | null;
    readonly status: EngineBlobThumbnailRecord["status"];
    readonly storageKey: string;
  }): Promise<EngineBlobThumbnailRecord | null> {
    if (input.images) {
      for (const image of input.images) {
        await this.client.dispatch({
          bytes: image.bytes,
          method: "writeBlob",
          storageKey: engineBlobThumbnailStorageKey(
            input.storageKey,
            image.size,
          ),
        });
      }
    }
    const response = await this.client.dispatch({
      method: "recordBlobThumbnail",
      mimeType: input.mimeType,
      status: input.status,
      storageKey: input.storageKey,
    });
    this.notify(input.storageKey);
    return response.kind === "blobThumbnail" ? response.thumbnail : null;
  }

  async delete(storageKey: string): Promise<boolean> {
    await Promise.all([
      this.client.dispatch({
        method: "deleteBlob",
        storageKey: engineBlobThumbnailStorageKey(storageKey, "small"),
      }),
      this.client.dispatch({
        method: "deleteBlob",
        storageKey: engineBlobThumbnailStorageKey(storageKey, "large"),
      }),
    ]).catch(() => undefined);
    const response = await this.client.dispatch({
      method: "deleteBlobThumbnail",
      storageKey,
    });
    this.notify(storageKey);
    return response.kind === "blobThumbnailDeleted" ? response.deleted : false;
  }

  async listCandidates(options?: {
    readonly after?: string | null;
    readonly limit?: number;
  }): Promise<EngineBlobsNeedingThumbnailsResult> {
    const response = await this.client.dispatch({
      ...(options?.after !== undefined ? { after: options.after } : {}),
      ...(options?.limit !== undefined ? { limit: options.limit } : {}),
      method: "listBlobsNeedingThumbnails",
    });
    return response.kind === "blobsNeedingThumbnails"
      ? response.result
      : { candidates: [], totalCount: 0 };
  }

  subscribeChanges(listener: (storageKey: string | null) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

const blobStoresByClient = new WeakMap<EngineClient, BlobStore>();
const thumbnailsByClient = new WeakMap<EngineClient, EngineThumbnailService>();

export function getOrCreateEngineBlobStore(client: EngineClient): BlobStore {
  let existing = blobStoresByClient.get(client);
  if (!existing) {
    existing = new EngineBackedBlobStore(client);
    blobStoresByClient.set(client, existing);
  }
  return existing;
}

export async function listEngineBlobInfo(
  client: EngineClient,
  input?: BlobInfoInput | undefined,
): Promise<BlobInfoList> {
  const trimmedQuery = input?.query?.trim();
  const normalizedInput = input
    ? {
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
        ...(input.offset !== undefined ? { offset: input.offset } : {}),
        ...(trimmedQuery ? { query: trimmedQuery } : {}),
        ...(input.sort !== undefined ? { sort: input.sort } : {}),
      }
    : undefined;
  const response = await client.dispatch({
    ...(normalizedInput && Object.keys(normalizedInput).length > 0
      ? { input: normalizedInput }
      : {}),
    method: "listBlobInfo",
  });
  if (response.kind !== "blobInfoList") {
    return { rows: [], totalCount: 0 };
  }
  return response.result;
}

export function getOrCreateEngineThumbnails(
  client: EngineClient,
): EngineThumbnailService {
  let existing = thumbnailsByClient.get(client);
  if (!existing) {
    existing = new EngineBackedThumbnails(client);
    thumbnailsByClient.set(client, existing);
  }
  return existing;
}
