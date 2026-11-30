import { createHmac, randomUUID } from "node:crypto";
import { constants, readdirSync, rmSync } from "node:fs";
import { type FileHandle, open, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  type BlobByteSource,
  type BlobBytes,
  type BlobStore,
  createBlobByteSource,
  readBlobByteSource,
} from "@tearleads/client-sdk";
import { errorCode } from "./errorCode";

interface FileBlobStoreOptions {
  /** Throws when the store lock is lost; checked before each change. */
  readonly assertWritable: () => void;
  /** Where the blobs are kept. It must exist. */
  readonly directory: string;
  /** The key file names are derived under. */
  readonly nameKey: Uint8Array;
}

const WRITE_CHUNK_BYTES = 5 * 1024 * 1024;
const BLOB_SUFFIX = ".blob";
/** Between a blob's name and the random part of a write in progress. */
const TEMPORARY_MARK = ".tmp.";
const READ_ONLY = constants.O_RDONLY | constants.O_NOFOLLOW;

/**
 * A storage key's file name: its HMAC-SHA-256 under the store's name key. No
 * key can name a path outside the directory, and without the name key nobody
 * can tell from the names which blobs are stored.
 */
function blobFileName(nameKey: Uint8Array, storageKey: string): string {
  const digest = createHmac("sha256", nameKey).update(storageKey).digest("hex");
  return `${digest}${BLOB_SUFFIX}`;
}

/**
 * What says a path still holds the file a source opened: a blob replaced, or
 * removed and written again, differs in at least one part.
 */
function fileIdentity(stats: {
  readonly ctimeNs: bigint;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly mtimeNs: bigint;
  readonly size: bigint;
}): string {
  return [stats.dev, stats.ino, stats.size, stats.mtimeNs, stats.ctimeNs].join(
    ":",
  );
}

/** Reads exactly `byteLength` bytes at `offset`, or throws. */
async function readExactly(
  file: FileHandle,
  offset: number,
  byteLength: number,
): Promise<BlobBytes> {
  const bytes = new Uint8Array(byteLength);
  let read = 0;
  while (read < byteLength) {
    const { bytesRead } = await file.read(
      bytes,
      read,
      byteLength - read,
      offset + read,
    );
    if (bytesRead === 0) {
      throw new Error("A stored blob ended before the bytes requested.");
    }
    read += bytesRead;
  }
  return bytes;
}

/**
 * The blob at `path` as a byte source, or null when there is none. Each read
 * opens the file again, so a source holds no descriptor, and fails if the
 * blob was replaced or removed since: a source reads one version or none.
 */
async function openSource(path: string): Promise<BlobByteSource | null> {
  let first: FileHandle;
  try {
    first = await open(path, READ_ONLY);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  }
  let opened: string;
  let storedBytes: number;
  try {
    const stats = await first.stat({ bigint: true });
    opened = fileIdentity(stats);
    storedBytes = Number(stats.size);
  } finally {
    await first.close();
  }
  return {
    byteLength: storedBytes,
    async read(offset, byteLength) {
      if (
        !Number.isSafeInteger(offset) ||
        !Number.isSafeInteger(byteLength) ||
        offset < 0 ||
        byteLength < 0 ||
        offset + byteLength > storedBytes
      ) {
        throw new Error("A blob read is outside the stored blob.");
      }
      const file = await open(path, READ_ONLY);
      try {
        if (fileIdentity(await file.stat({ bigint: true })) !== opened) {
          throw new Error("A stored blob changed while it was being read.");
        }
        return await readExactly(file, offset, byteLength);
      } finally {
        await file.close();
      }
    },
  };
}

/** Writes all of `source` to `file` and flushes it to the disk. */
async function writeSource(
  file: FileHandle,
  source: BlobByteSource,
): Promise<void> {
  for (let offset = 0; offset < source.byteLength; ) {
    const requested = Math.min(WRITE_CHUNK_BYTES, source.byteLength - offset);
    const chunk = await source.read(offset, requested);
    if (chunk.byteLength !== requested) {
      throw new Error("A blob byte source returned an incomplete read.");
    }
    let written = 0;
    while (written < chunk.byteLength) {
      const result = await file.write(
        chunk,
        written,
        chunk.byteLength - written,
        offset + written,
      );
      written += result.bytesWritten;
    }
    offset += chunk.byteLength;
  }
  await file.sync();
}

/** Makes a rename or removal in `directory` survive a power loss. */
async function syncDirectory(directory: string): Promise<void> {
  const handle = await open(directory, constants.O_RDONLY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * Removes writes a killed command left unfinished. The caller holds the store
 * lock, so no write in `directory` is in progress.
 */
function removeUnfinishedWrites(
  directory: string,
  assertWritable: () => void,
): void {
  for (const name of readdirSync(directory)) {
    if (name.includes(`${BLOB_SUFFIX}${TEMPORARY_MARK}`)) {
      assertWritable();
      rmSync(join(directory, name), { force: true });
    }
  }
}

/**
 * A blob store over a directory: one file per storage key, each written whole
 * to a private temporary file and renamed into place, so a reader or a crash
 * sees the old blob or the new one, never part of either. It stores the bytes
 * it is given; `wrapEncryptedBlobStore` goes around it for encryption.
 */
export function createFileBlobStore({
  assertWritable,
  directory,
  nameKey,
}: FileBlobStoreOptions): BlobStore {
  removeUnfinishedWrites(directory, assertWritable);
  /** The last change queued for each key; changes to one key run in turn. */
  const changes = new Map<string, Promise<void>>();
  const inTurn = (storageKey: string, change: () => Promise<void>) => {
    const previous = changes.get(storageKey) ?? Promise.resolve();
    const result = previous.then(change);
    const settled = result.catch(() => undefined);
    changes.set(storageKey, settled);
    return result.finally(() => {
      if (changes.get(storageKey) === settled) changes.delete(storageKey);
    });
  };
  const pathFor = (storageKey: string) =>
    join(directory, blobFileName(nameKey, storageKey));

  const write = async (
    storageKey: string,
    source: BlobByteSource,
    assertCurrent?: () => void,
  ) => {
    const path = pathFor(storageKey);
    const temporary = `${path}${TEMPORARY_MARK}${randomUUID()}`;
    // A command that lost the store stops before a write of any size.
    assertWritable();
    try {
      const file = await open(temporary, "wx", 0o600);
      try {
        await writeSource(file, source);
      } finally {
        await file.close();
      }
      assertCurrent?.();
      assertWritable();
      await rename(temporary, path);
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
    await syncDirectory(directory);
  };

  return {
    deleteBytes: (storageKey, assertCurrent) =>
      inTurn(storageKey, async () => {
        assertCurrent?.();
        assertWritable();
        await rm(pathFor(storageKey), { force: true });
        await syncDirectory(directory);
      }),
    openByteSource: (storageKey) => openSource(pathFor(storageKey)),
    async readBytes(storageKey) {
      const source = await openSource(pathFor(storageKey));
      return source ? readBlobByteSource(source) : null;
    },
    writeByteSource: (storageKey, source, assertCurrent) =>
      inTurn(storageKey, () =>
        // Checks the source's length before any of it is trusted.
        write(storageKey, createBlobByteSource(source), assertCurrent),
      ),
    writeBytes: (storageKey, bytes, assertCurrent) =>
      inTurn(storageKey, () =>
        write(storageKey, createBlobByteSource(bytes), assertCurrent),
      ),
  };
}
