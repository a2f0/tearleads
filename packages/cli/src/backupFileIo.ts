import { randomUUID } from "node:crypto";
import { constants, rmSync } from "node:fs";
import {
  type FileHandle,
  link,
  open,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type {
  BackupByteSink,
  BackupByteSource,
  BackupSummary,
  BlobBytes,
} from "@tearleads/client-sdk";
import { errorCode } from "./storage/errorCode";

const READ_ONLY =
  constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0);

function callerWorkingDirectory(): string {
  const { INIT_CWD } = process.env;
  return INIT_CWD && INIT_CWD.length > 0 ? INIT_CWD : process.cwd();
}

export function formatBackupByteCount(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  }
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

export function formatBackupSummaryLine(summary: BackupSummary): string {
  return `Tables: ${summary.tableCount}, rows: ${summary.rowCount}, files: ${summary.blobCount} (${formatBackupByteCount(summary.blobBytes)}), missing files: ${summary.missingBlobCount}.`;
}

async function readExactly(
  file: FileHandle,
  offset: number,
  byteLength: number,
): Promise<BlobBytes> {
  const bytes: BlobBytes = new Uint8Array(byteLength);
  let read = 0;
  while (read < byteLength) {
    const { bytesRead } = await file.read(
      bytes,
      read,
      byteLength - read,
      offset + read,
    );
    if (bytesRead === 0) {
      throw new Error("Backup file ended unexpectedly while reading.");
    }
    read += bytesRead;
  }
  return bytes;
}

async function writeAll(file: FileHandle, chunk: Uint8Array): Promise<void> {
  let written = 0;
  while (written < chunk.byteLength) {
    const { bytesWritten } = await file.write(
      chunk,
      written,
      chunk.byteLength - written,
    );
    if (bytesWritten === 0) {
      throw new Error("Backup file write returned zero bytes.");
    }
    written += bytesWritten;
  }
}

async function syncDirectoryBestEffort(directory: string): Promise<void> {
  try {
    const handle = await open(directory, constants.O_RDONLY);
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    // Some filesystems do not support fsync on directories.
  }
}

export interface OpenedBackupFileSource {
  close(): Promise<void>;
  readonly path: string;
  readonly source: BackupByteSource;
}

/**
 * Opens a `.tbu` backup file as a constant-memory random-access
 * `BackupByteSource`. Symbolic links and non-regular files are refused.
 */
export async function openBackupFileSource(
  filePath: string,
): Promise<OpenedBackupFileSource> {
  const resolvedPath = resolve(callerWorkingDirectory(), filePath);
  let file: FileHandle;
  try {
    file = await open(resolvedPath, READ_ONLY);
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT") {
      throw new Error(`No backup file at ${resolvedPath}.`, { cause: error });
    }
    if (code === "ELOOP") {
      throw new Error(`Backup file at ${resolvedPath} must not be a symlink.`, {
        cause: error,
      });
    }
    throw error;
  }

  let byteLength: number;
  try {
    const info = await file.stat();
    if (!info.isFile()) {
      throw new Error(`Backup path ${resolvedPath} is not a regular file.`);
    }
    byteLength = info.size;
  } catch (error) {
    await file.close();
    throw error;
  }

  return {
    close: () => file.close(),
    path: resolvedPath,
    source: {
      byteLength,
      async read(offset: number, length: number): Promise<BlobBytes> {
        if (
          !Number.isSafeInteger(offset) ||
          !Number.isSafeInteger(length) ||
          offset < 0 ||
          length < 0 ||
          offset > byteLength ||
          length > byteLength - offset
        ) {
          throw new Error("Backup file read range is out of bounds.");
        }
        if (length === 0) {
          return new Uint8Array(0);
        }
        return readExactly(file, offset, length);
      },
    },
  };
}

async function statIfExists(path: string) {
  try {
    return await stat(path);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  }
}

async function assertWritableOutputTarget(
  targetPath: string,
  force: boolean,
): Promise<void> {
  const existing = await statIfExists(targetPath);
  if (existing?.isDirectory()) {
    throw new Error(`Backup output path ${targetPath} is a directory.`);
  }
  if (existing && !force) {
    throw new Error(
      `Backup file already exists at ${targetPath}. Pass --force to overwrite it.`,
    );
  }
  const parent = dirname(targetPath);
  const parentInfo = await statIfExists(parent);
  if (!parentInfo) {
    throw new Error(`Backup output directory does not exist: ${parent}.`);
  }
  if (!parentInfo.isDirectory()) {
    throw new Error(`Backup output directory ${parent} is not a directory.`);
  }
}

/**
 * Resolves the destination path for a backup export, checks that its parent
 * directory exists, and refuses to overwrite an existing file unless `force`
 * is set.
 */
export async function resolveBackupOutputPath(input: {
  readonly cwd?: string | undefined;
  readonly defaultFileName: string;
  readonly force: boolean;
  readonly outputPath?: string | undefined;
}): Promise<string> {
  const baseDir = input.cwd ?? callerWorkingDirectory();
  let targetPath = input.outputPath
    ? resolve(baseDir, input.outputPath)
    : join(baseDir, input.defaultFileName);

  const existing = await statIfExists(targetPath);
  if (existing?.isDirectory()) {
    targetPath = join(targetPath, input.defaultFileName);
  }

  await assertWritableOutputTarget(targetPath, input.force);
  return targetPath;
}

async function commitTemporaryBackupFile(
  temporaryPath: string,
  outputPath: string,
  force: boolean,
): Promise<void> {
  if (force) {
    await rename(temporaryPath, outputPath);
    return;
  }
  // Hard-linking atomically fails with EEXIST if another process created
  // outputPath while the backup was syncing/exporting. Fall back to stat +
  // rename on filesystems that do not support hard links (e.g. exFAT, SMB).
  try {
    await link(temporaryPath, outputPath);
  } catch (error) {
    const code = errorCode(error);
    if (code === "EEXIST") {
      throw new Error(
        `Backup file already exists at ${outputPath}. Pass --force to overwrite it.`,
        { cause: error },
      );
    }
    if (
      code === "EPERM" ||
      code === "ENOTSUP" ||
      code === "EOPNOTSUPP" ||
      code === "ENOSYS"
    ) {
      if (await statIfExists(outputPath)) {
        throw new Error(
          `Backup file already exists at ${outputPath}. Pass --force to overwrite it.`,
          { cause: error },
        );
      }
      await rename(temporaryPath, outputPath);
      return;
    }
    throw error;
  }
  try {
    await rm(temporaryPath, { force: true });
  } catch {
    // The archive is already atomically linked at outputPath.
  }
}

/**
 * Streams backup chunks directly to a private `0o600` temporary file beside
 * `outputPath`, syncs it to disk, and commits it atomically into place.
 * Registers a synchronous process-exit cleanup handler so an interrupt or
 * timeout never leaves a partial temporary archive behind.
 */
export async function writeBackupToFile<T>(
  outputPath: string,
  options: { readonly force: boolean },
  work: (sink: BackupByteSink) => Promise<T>,
): Promise<T> {
  const temporaryPath = `${outputPath}.tmp.${randomUUID()}`;
  const file = await open(temporaryPath, "wx", 0o600);
  const cleanupOnExit = () => {
    try {
      rmSync(temporaryPath, { force: true });
    } catch {
      // Best-effort cleanup on abrupt exit.
    }
  };
  process.once("exit", cleanupOnExit);
  let closed = false;
  try {
    const result = await work({
      async write(chunk: Uint8Array): Promise<void> {
        if (chunk.byteLength === 0) return;
        await writeAll(file, chunk);
      },
    });
    await file.sync();
    await file.close();
    closed = true;
    await commitTemporaryBackupFile(temporaryPath, outputPath, options.force);
    process.off("exit", cleanupOnExit);
    await syncDirectoryBestEffort(dirname(outputPath));
    return result;
  } catch (error) {
    if (!closed) {
      await file.close().catch(() => undefined);
    }
    await rm(temporaryPath, { force: true }).catch(() => undefined);
    process.off("exit", cleanupOnExit);
    throw error;
  }
}
