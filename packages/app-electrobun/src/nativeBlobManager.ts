import { createHash, randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
  type FileHandle,
  mkdir,
  open,
  rename,
  rm,
  unlink,
} from "node:fs/promises";
import { join } from "node:path";

const MAX_ACTIVE_UPLOADS = 16;
export const MAX_NATIVE_BLOB_READ_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_UPLOAD_BYTES = 512 * 1024 * 1024;
const DEFAULT_UPLOAD_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
const IS_WINDOWS = process.platform === "win32";
const OPEN_NOFOLLOW_FLAG = IS_WINDOWS ? 0 : fsConstants.O_NOFOLLOW;

/** Caller-input or protocol limit error (mapped to HTTP 400 by the bridge). */
export class NativeBlobValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NativeBlobValidationError";
  }
}

interface ActiveBlobUpload {
  bytesWritten: number;
  closed: boolean;
  readonly dirPath: string;
  readonly filePath: string;
  readonly handle: FileHandle;
  lastActivityMs: number;
  tail: Promise<void>;
  readonly tmpPath: string;
}

export interface NativeBlobManagerOptions {
  readonly maxUploadBytes?: number | undefined;
  readonly now?: (() => number) | undefined;
  readonly uploadIdleTimeoutMs?: number | undefined;
}

export interface NativeBlobReadResult {
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly totalByteLength: number;
}

export interface NativeBlobStatResult {
  readonly byteLength: number;
  readonly exists: boolean;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function assertNonEmptyLabel(value: string, label: string): void {
  if (value.length === 0) {
    throw new NativeBlobValidationError(`${label} must be non-empty.`);
  }
}

function isErrorWithCode(error: unknown, expectedCode: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    Reflect.get(error, "code") === expectedCode
  );
}

async function unlinkIfPresent(filePath: string): Promise<void> {
  try {
    await unlink(filePath);
  } catch (error) {
    if (!isErrorWithCode(error, "ENOENT")) {
      throw error;
    }
  }
}

async function syncDirectoryBestEffort(dirPath: string): Promise<void> {
  if (IS_WINDOWS) {
    return;
  }
  let dirHandle: FileHandle | undefined;
  try {
    dirHandle = await open(dirPath, fsConstants.O_RDONLY | OPEN_NOFOLLOW_FLAG);
    await dirHandle.sync();
  } catch {
    // Directory fsync is best-effort across filesystems; the file itself is
    // already synced and atomically renamed into place.
  } finally {
    await dirHandle?.close();
  }
}

function resolveBlobLocation(
  blobsDir: string,
  namespace: string,
  storageKey: string,
): { readonly dirPath: string; readonly filePath: string } {
  assertNonEmptyLabel(namespace, "Blob namespace");
  assertNonEmptyLabel(storageKey, "Blob storageKey");
  const dirPath = join(blobsDir, sha256Hex(namespace));
  const filePath = join(dirPath, `${sha256Hex(storageKey)}.blob`);
  return { dirPath, filePath };
}

function assertOptionalRangeParams(
  offset: number | undefined,
  byteLength: number | undefined,
): void {
  if (offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0)) {
    throw new NativeBlobValidationError(
      "Blob read range must use non-negative safe integers.",
    );
  }
  if (
    byteLength !== undefined &&
    (!Number.isSafeInteger(byteLength) || byteLength < 0)
  ) {
    throw new NativeBlobValidationError(
      "Blob read range must use non-negative safe integers.",
    );
  }
  if (byteLength !== undefined && byteLength > MAX_NATIVE_BLOB_READ_BYTES) {
    throw new NativeBlobValidationError(
      `Blob read range exceeds ${MAX_NATIVE_BLOB_READ_BYTES} bytes; use chunked range reads.`,
    );
  }
}

function assertRangeBounds(
  totalByteLength: number,
  offset: number,
  byteLength: number,
): void {
  assertOptionalRangeParams(offset, byteLength);
  if (offset + byteLength > totalByteLength) {
    throw new NativeBlobValidationError(
      "Blob read range exceeds stored file length.",
    );
  }
}

async function writeChunkBytes(
  upload: ActiveBlobUpload,
  chunk: Uint8Array,
): Promise<void> {
  let written = 0;
  while (written < chunk.byteLength) {
    const { bytesWritten } = await upload.handle.write(
      chunk,
      written,
      chunk.byteLength - written,
    );
    if (bytesWritten === 0) {
      throw new Error("Short write while writing native blob chunk.");
    }
    written += bytesWritten;
    upload.bytesWritten += bytesWritten;
  }
}

export class NativeBlobManager {
  private readonly blobsDir: string;
  private readonly maxUploadBytes: number;
  private readonly now: () => number;
  private readonly uploadIdleTimeoutMs: number;
  private readonly uploads = new Map<string, ActiveBlobUpload>();

  constructor(blobsDir: string, options: NativeBlobManagerOptions = {}) {
    this.blobsDir = blobsDir;
    this.maxUploadBytes = options.maxUploadBytes ?? DEFAULT_MAX_UPLOAD_BYTES;
    this.now = options.now ?? Date.now;
    this.uploadIdleTimeoutMs =
      options.uploadIdleTimeoutMs ?? DEFAULT_UPLOAD_IDLE_TIMEOUT_MS;
  }

  async stat(
    namespace: string,
    storageKey: string,
  ): Promise<NativeBlobStatResult> {
    const { filePath } = resolveBlobLocation(
      this.blobsDir,
      namespace,
      storageKey,
    );
    let handle: FileHandle | undefined;
    try {
      handle = await open(filePath, fsConstants.O_RDONLY | OPEN_NOFOLLOW_FLAG);
      const stats = await handle.stat();
      if (!stats.isFile()) {
        throw new Error("Stored blob path is not a regular file.");
      }
      return { byteLength: stats.size, exists: true };
    } catch (error) {
      if (isErrorWithCode(error, "ENOENT")) {
        return { byteLength: 0, exists: false };
      }
      throw error;
    } finally {
      await handle?.close();
    }
  }

  async readRange(
    namespace: string,
    storageKey: string,
    offset?: number,
    byteLength?: number,
  ): Promise<NativeBlobReadResult | null> {
    const { filePath } = resolveBlobLocation(
      this.blobsDir,
      namespace,
      storageKey,
    );
    assertOptionalRangeParams(offset, byteLength);
    let handle: FileHandle | undefined;
    try {
      handle = await open(filePath, fsConstants.O_RDONLY | OPEN_NOFOLLOW_FLAG);
      const stats = await handle.stat();
      if (!stats.isFile()) {
        throw new Error("Stored blob path is not a regular file.");
      }
      const totalByteLength = stats.size;
      const resolvedOffset = offset ?? 0;
      const resolvedLength = byteLength ?? totalByteLength - resolvedOffset;
      assertRangeBounds(totalByteLength, resolvedOffset, resolvedLength);

      const output = new Uint8Array(resolvedLength);
      let readSoFar = 0;
      while (readSoFar < resolvedLength) {
        const { bytesRead } = await handle.read(
          output,
          readSoFar,
          resolvedLength - readSoFar,
          resolvedOffset + readSoFar,
        );
        if (bytesRead === 0) {
          throw new Error("Unexpected end of file while reading blob.");
        }
        readSoFar += bytesRead;
      }
      return { bytes: output, totalByteLength };
    } catch (error) {
      if (isErrorWithCode(error, "ENOENT")) {
        return null;
      }
      throw error;
    } finally {
      await handle?.close();
    }
  }

  async writeBytes(
    namespace: string,
    storageKey: string,
    bytes: Uint8Array,
  ): Promise<void> {
    const uploadId = await this.beginWrite(namespace, storageKey);
    try {
      if (bytes.byteLength > 0) {
        await this.appendChunk(uploadId, bytes);
      }
      await this.commitWrite(uploadId);
    } catch (error) {
      await this.abortWrite(uploadId);
      throw error;
    }
  }

  async beginWrite(namespace: string, storageKey: string): Promise<string> {
    await this.reapExpiredUploads();
    if (this.uploads.size >= MAX_ACTIVE_UPLOADS) {
      throw new NativeBlobValidationError(
        "Too many concurrent native blob uploads.",
      );
    }
    const { dirPath, filePath } = resolveBlobLocation(
      this.blobsDir,
      namespace,
      storageKey,
    );
    await mkdir(dirPath, { mode: 0o700, recursive: true });
    const uploadId = randomBytes(16).toString("hex");
    const tmpPath = join(dirPath, `.${uploadId}.tmp`);
    const flags =
      fsConstants.O_WRONLY |
      fsConstants.O_CREAT |
      fsConstants.O_EXCL |
      OPEN_NOFOLLOW_FLAG;
    const handle = await open(tmpPath, flags, 0o600);
    this.uploads.set(uploadId, {
      bytesWritten: 0,
      closed: false,
      dirPath,
      filePath,
      handle,
      lastActivityMs: this.now(),
      tail: Promise.resolve(),
      tmpPath,
    });
    return uploadId;
  }

  async appendChunk(uploadId: string, chunk: Uint8Array): Promise<void> {
    await this.reapExpiredUploads();
    const upload = this.uploads.get(uploadId);
    if (!upload) {
      throw new NativeBlobValidationError(
        "Unknown or closed native blob upload.",
      );
    }
    await this.serializeUploadOp(upload, async () => {
      if (upload.closed) {
        throw new NativeBlobValidationError(
          "Unknown or closed native blob upload.",
        );
      }
      if (upload.bytesWritten + chunk.byteLength > this.maxUploadBytes) {
        await this.cleanupUploadUnlocked(uploadId, upload);
        throw new NativeBlobValidationError(
          `Native blob upload exceeds maximum size (${this.maxUploadBytes} bytes).`,
        );
      }
      upload.lastActivityMs = this.now();
      try {
        await writeChunkBytes(upload, chunk);
      } catch (error) {
        await this.cleanupUploadUnlocked(uploadId, upload);
        throw error;
      }
    });
  }

  async commitWrite(uploadId: string): Promise<void> {
    await this.reapExpiredUploads();
    const upload = this.uploads.get(uploadId);
    if (!upload) {
      throw new NativeBlobValidationError(
        "Unknown or closed native blob upload.",
      );
    }
    await this.serializeUploadOp(upload, async () => {
      if (upload.closed) {
        throw new NativeBlobValidationError(
          "Unknown or closed native blob upload.",
        );
      }
      upload.closed = true;
      this.uploads.delete(uploadId);
      try {
        await upload.handle.sync();
        await upload.handle.close();
        await rename(upload.tmpPath, upload.filePath);
        await syncDirectoryBestEffort(upload.dirPath);
      } catch (error) {
        await upload.handle.close().catch(() => undefined);
        await unlinkIfPresent(upload.tmpPath).catch(() => undefined);
        throw error;
      }
    });
  }

  async abortWrite(uploadId: string): Promise<void> {
    const upload = this.uploads.get(uploadId);
    if (!upload) {
      return;
    }
    await this.serializeUploadOp(upload, async () => {
      await this.cleanupUploadUnlocked(uploadId, upload);
    });
  }

  async deleteBytes(namespace: string, storageKey: string): Promise<void> {
    const { filePath } = resolveBlobLocation(
      this.blobsDir,
      namespace,
      storageKey,
    );
    await unlinkIfPresent(filePath);
  }

  async closeAll(): Promise<void> {
    await Promise.all(
      [...this.uploads.keys()].map((uploadId) => this.abortWrite(uploadId)),
    );
  }

  async wipeAll(): Promise<void> {
    await this.closeAll();
    await rm(this.blobsDir, { force: true, recursive: true });
  }

  private async cleanupUploadUnlocked(
    uploadId: string,
    upload: ActiveBlobUpload,
  ): Promise<void> {
    if (upload.closed) {
      return;
    }
    upload.closed = true;
    this.uploads.delete(uploadId);
    await upload.handle.close().catch(() => undefined);
    await unlinkIfPresent(upload.tmpPath).catch(() => undefined);
  }

  private serializeUploadOp(
    upload: ActiveBlobUpload,
    operation: () => Promise<void>,
  ): Promise<void> {
    const next = upload.tail.then(operation);
    upload.tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async reapExpiredUploads(): Promise<void> {
    const cutoff = this.now() - this.uploadIdleTimeoutMs;
    const expiredIds: string[] = [];
    for (const [uploadId, upload] of this.uploads.entries()) {
      if (upload.lastActivityMs <= cutoff) {
        expiredIds.push(uploadId);
      }
    }
    await Promise.all(expiredIds.map((uploadId) => this.abortWrite(uploadId)));
  }
}
