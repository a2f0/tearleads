import type {
  AttachmentThumbnail,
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

const MAX_CONCURRENT_THUMBNAIL_READS = 6;

export interface EngineThumbnailService
  extends Pick<Thumbnails, "clear" | "read" | "subscribeChanges"> {
  delete(storageKey: string): Promise<boolean>;
  getMetadata(storageKey: string): Promise<EngineBlobThumbnailRecord | null>;
  listCandidates(options?: {
    readonly after?: string | null;
    readonly limit?: number;
    readonly rendererVersion?: number;
  }): Promise<EngineBlobsNeedingThumbnailsResult>;
  record(input: {
    readonly images?: ReadonlyArray<{
      readonly bytes: Uint8Array;
      readonly size: BlobThumbnailSize;
    }>;
    readonly mimeType: string | null;
    readonly rendererVersion?: number;
    readonly status: EngineBlobThumbnailRecord["status"];
    readonly storageKey: string;
  }): Promise<EngineBlobThumbnailRecord | null>;
  subscribeStaleEvictions(
    listener: (storageKey: string) => void,
    options?: { readonly canRedraw?: (() => boolean) | undefined },
  ): () => void;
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

interface StaleEvictionSubscription {
  readonly canRedraw: () => boolean;
  readonly listener: (storageKey: string) => void;
}

interface ReadGenerationToken {
  readonly clearGeneration: number;
  readonly keyGeneration: number;
}

class EngineBackedThumbnails implements EngineThumbnailService {
  private readonly listeners = new Set<(storageKey: string | null) => void>();
  private readonly staleEvictionSubscriptions =
    new Set<StaleEvictionSubscription>();
  private readonly inFlightReads = new Map<
    string,
    {
      readonly clearGeneration: number;
      readonly keyGeneration: number;
      readonly promise: Promise<AttachmentThumbnail | null>;
    }
  >();
  private readonly keyGenerations = new Map<string, number>();
  private readonly readQueue: Array<() => void> = [];
  private activeReads = 0;
  private clearGeneration = 0;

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

  private canRedrawStale(): boolean {
    for (const sub of Array.from(this.staleEvictionSubscriptions)) {
      try {
        if (sub.canRedraw()) {
          return true;
        }
      } catch {
        // Guard errors must not starve sibling subscribers.
      }
    }
    return false;
  }

  private notifyStaleEviction(storageKey: string): void {
    for (const sub of Array.from(this.staleEvictionSubscriptions)) {
      try {
        if (sub.canRedraw()) {
          sub.listener(storageKey);
        }
      } catch {
        // Subscriber errors must not starve sibling listeners.
      }
    }
  }

  private captureKeyGeneration(storageKey: string): ReadGenerationToken {
    return {
      clearGeneration: this.clearGeneration,
      keyGeneration: this.keyGenerations.get(storageKey) ?? 0,
    };
  }

  private isSameKeyGeneration(
    storageKey: string,
    token: ReadGenerationToken,
  ): boolean {
    return (
      this.clearGeneration === token.clearGeneration &&
      (this.keyGenerations.get(storageKey) ?? 0) === token.keyGeneration
    );
  }

  private bumpKeyGeneration(storageKey: string): void {
    this.keyGenerations.set(
      storageKey,
      (this.keyGenerations.get(storageKey) ?? 0) + 1,
    );
    this.inFlightReads.delete(
      engineBlobThumbnailStorageKey(storageKey, "small"),
    );
    this.inFlightReads.delete(
      engineBlobThumbnailStorageKey(storageKey, "large"),
    );
  }

  private bumpClearGeneration(): void {
    this.clearGeneration += 1;
    this.keyGenerations.clear();
    this.inFlightReads.clear();
  }

  private async runQueuedRead<T>(task: () => Promise<T>): Promise<T> {
    if (this.activeReads >= MAX_CONCURRENT_THUMBNAIL_READS) {
      await new Promise<void>((resolve) => {
        this.readQueue.push(resolve);
      });
    } else {
      this.activeReads += 1;
    }
    try {
      return await task();
    } finally {
      // Hand the slot directly to the next queued waiter without decrementing
      // so a concurrent caller arriving between microtasks cannot exceed the cap.
      const next = this.readQueue.shift();
      if (next) {
        next();
      } else {
        this.activeReads -= 1;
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

  private async performRead(
    storageKey: string,
    size: BlobThumbnailSize,
    token: ReadGenerationToken,
  ): Promise<AttachmentThumbnail | null> {
    const metadata = await this.getMetadata(storageKey);
    if (metadata?.status !== "ready" || !metadata.mimeType) {
      return null;
    }
    const blobRes = await this.client.dispatch({
      method: "readBlob",
      storageKey: engineBlobThumbnailStorageKey(storageKey, size),
    });
    if (blobRes.kind !== "blobRead") {
      return null;
    }
    if (!blobRes.bytes) {
      // Only evict when a redraw can follow and no concurrent mutation on this
      // key (or global clear) superseded this read.
      if (
        this.isSameKeyGeneration(storageKey, token) &&
        this.canRedrawStale()
      ) {
        let shouldRedraw = false;
        try {
          const deleteRes = await this.client.dispatch({
            method: "deleteBlobThumbnail",
            storageKey,
          });
          shouldRedraw =
            deleteRes.kind === "blobThumbnailDeleted" && deleteRes.deleted;
        } catch {
          // Rust marks the row `retryable` before deleting derived files, so a
          // partial delete failure can still leave a row ready to redraw.
          shouldRedraw = true;
        }
        if (shouldRedraw) {
          this.bumpKeyGeneration(storageKey);
          this.notifyStaleEviction(storageKey);
        }
      }
      return null;
    }
    return {
      bytes: toArrayBufferBytes(blobRes.bytes),
      mimeType: metadata.mimeType,
    };
  }

  read(
    storageKey: string,
    size: BlobThumbnailSize,
  ): Promise<AttachmentThumbnail | null> {
    const cacheKey = engineBlobThumbnailStorageKey(storageKey, size);
    const token = this.captureKeyGeneration(storageKey);
    const existing = this.inFlightReads.get(cacheKey);
    if (
      existing &&
      existing.clearGeneration === token.clearGeneration &&
      existing.keyGeneration === token.keyGeneration
    ) {
      return existing.promise;
    }
    const promise = this.runQueuedRead(() =>
      this.performRead(storageKey, size, token),
    ).finally(() => {
      const current = this.inFlightReads.get(cacheKey);
      if (current?.promise === promise) {
        this.inFlightReads.delete(cacheKey);
      }
    });
    this.inFlightReads.set(cacheKey, {
      clearGeneration: token.clearGeneration,
      keyGeneration: token.keyGeneration,
      promise,
    });
    return promise;
  }

  async record(input: {
    readonly images?: ReadonlyArray<{
      readonly bytes: Uint8Array;
      readonly size: BlobThumbnailSize;
    }>;
    readonly mimeType: string | null;
    readonly rendererVersion?: number;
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
      ...(input.rendererVersion !== undefined
        ? { rendererVersion: input.rendererVersion }
        : {}),
      status: input.status,
      storageKey: input.storageKey,
    });
    this.bumpKeyGeneration(input.storageKey);
    this.notify(input.storageKey);
    return response.kind === "blobThumbnail" ? response.thumbnail : null;
  }

  async delete(storageKey: string): Promise<boolean> {
    try {
      const response = await this.client.dispatch({
        method: "deleteBlobThumbnail",
        storageKey,
      });
      return response.kind === "blobThumbnailDeleted"
        ? response.deleted
        : false;
    } finally {
      this.bumpKeyGeneration(storageKey);
      this.notify(storageKey);
    }
  }

  async clear(): Promise<number> {
    try {
      const response = await this.client.dispatch({
        method: "clearBlobThumbnails",
      });
      return response.kind === "blobThumbnailsCleared"
        ? response.clearedCount
        : 0;
    } finally {
      this.bumpClearGeneration();
      this.notify(null);
    }
  }

  async listCandidates(options?: {
    readonly after?: string | null;
    readonly limit?: number;
    readonly rendererVersion?: number;
  }): Promise<EngineBlobsNeedingThumbnailsResult> {
    const response = await this.client.dispatch({
      ...(options?.after !== undefined ? { after: options.after } : {}),
      ...(options?.limit !== undefined ? { limit: options.limit } : {}),
      ...(options?.rendererVersion !== undefined
        ? { rendererVersion: options.rendererVersion }
        : {}),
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

  subscribeStaleEvictions(
    listener: (storageKey: string) => void,
    options?: { readonly canRedraw?: (() => boolean) | undefined },
  ): () => void {
    const subscription: StaleEvictionSubscription = {
      canRedraw: options?.canRedraw ?? (() => true),
      listener,
    };
    this.staleEvictionSubscriptions.add(subscription);
    return () => {
      this.staleEvictionSubscriptions.delete(subscription);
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
