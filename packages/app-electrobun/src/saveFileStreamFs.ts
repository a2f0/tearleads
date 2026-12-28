import {
  close as closeCallback,
  fsync as fsyncCallback,
  open as openCallback,
  write as writeCallback,
} from "node:fs";
import { link, readdir, rename, stat, unlink } from "node:fs/promises";
import { extname, join } from "node:path";

const MAX_DECONFLICT_ATTEMPTS = 10_000;
const PART_FILE_PATTERN = /^\.tearleads-download-([0-9a-f]{32})\.part$/u;

function errorCode(error: unknown): string | null {
  if (typeof error !== "object" || error === null) {
    return null;
  }
  const code = Reflect.get(error, "code");
  return typeof code === "string" ? code : null;
}

export function isDiskFullFsError(error: unknown): boolean {
  const code = errorCode(error);
  return code === "ENOSPC" || code === "EDQUOT";
}

function isUnsupportedLinkError(code: string | null): boolean {
  return (
    code === "EXDEV" ||
    code === "EPERM" ||
    code === "ENOTSUP" ||
    code === "EOPNOTSUPP" ||
    code === "ENOSYS"
  );
}

// Use raw numeric file descriptors instead of `fs/promises` `FileHandle` so
// `closeSync()` during synchronous `process.once("exit")` shutdown never leaves
// behind an unclosed `FileHandle` wrapper whose GC finalizer throws in Bun.
export function openExclusiveFd(path: string): Promise<number> {
  return new Promise((resolve, reject) => {
    openCallback(path, "wx", 0o600, (error, fd) => {
      if (error) {
        reject(error);
      } else {
        resolve(fd);
      }
    });
  });
}

function writeOnceToFd(
  fd: number,
  bytes: Uint8Array,
  offset: number,
  length: number,
): Promise<number> {
  return new Promise((resolve, reject) => {
    writeCallback(fd, bytes, offset, length, null, (error, bytesWritten) => {
      if (error) {
        reject(error);
      } else {
        resolve(bytesWritten);
      }
    });
  });
}

export async function writeAllBytes(
  fd: number,
  bytes: Uint8Array,
): Promise<void> {
  let offset = 0;
  while (offset < bytes.byteLength) {
    const bytesWritten = await writeOnceToFd(
      fd,
      bytes,
      offset,
      bytes.byteLength - offset,
    );
    if (bytesWritten <= 0) {
      throw new Error("Short write while streaming download chunk.");
    }
    offset += bytesWritten;
  }
}

export function fsyncFd(fd: number): Promise<void> {
  return new Promise((resolve, reject) => {
    fsyncCallback(fd, (error) => {
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    });
  });
}

export function closeFd(fd: number): Promise<void> {
  return new Promise((resolve, reject) => {
    closeCallback(fd, (error) => {
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    });
  });
}

async function reserveCandidateExclusively(
  candidate: string,
): Promise<boolean> {
  try {
    const fd = await openExclusiveFd(candidate);
    await closeFd(fd);
    return true;
  } catch (error) {
    if (errorCode(error) === "EEXIST") {
      return false;
    }
    throw error;
  }
}

function candidateDownloadPath(
  downloadsDir: string,
  fileName: string,
  stem: string,
  extension: string,
  attempt: number,
): string {
  return attempt === 0
    ? join(downloadsDir, fileName)
    : join(downloadsDir, `${stem} (${attempt})${extension}`);
}

async function commitByExclusiveRename(
  downloadsDir: string,
  stem: string,
  extension: string,
  fileName: string,
  partPath: string,
): Promise<string> {
  for (let attempt = 0; attempt < MAX_DECONFLICT_ATTEMPTS; attempt += 1) {
    const candidate = candidateDownloadPath(
      downloadsDir,
      fileName,
      stem,
      extension,
      attempt,
    );
    if (!(await reserveCandidateExclusively(candidate))) {
      continue;
    }
    try {
      await rename(partPath, candidate);
      return candidate;
    } catch (error) {
      await unlink(candidate).catch(() => undefined);
      throw error;
    }
  }
  throw new Error("Unable to allocate unique download filename.");
}

export async function commitPartFileUniquely(
  downloadsDir: string,
  fileName: string,
  partPath: string,
  linkFile: (existingPath: string, newPath: string) => Promise<void> = link,
): Promise<string> {
  const extension = extname(fileName);
  const stem = fileName.slice(0, fileName.length - extension.length);

  for (let attempt = 0; attempt < MAX_DECONFLICT_ATTEMPTS; attempt += 1) {
    const candidate = candidateDownloadPath(
      downloadsDir,
      fileName,
      stem,
      extension,
      attempt,
    );
    try {
      // Atomic exclusive hard-link avoids TOCTOU overwrites when concurrent
      // downloads race on the same base filename.
      await linkFile(partPath, candidate);
      await unlink(partPath).catch(() => undefined);
      return candidate;
    } catch (error) {
      const code = errorCode(error);
      if (code === "EEXIST") {
        continue;
      }
      if (isUnsupportedLinkError(code)) {
        return commitByExclusiveRename(
          downloadsDir,
          stem,
          extension,
          fileName,
          partPath,
        );
      }
      throw error;
    }
  }

  throw new Error("Unable to allocate unique download filename.");
}

export async function sweepOrphanedPartFiles(
  downloadsDir: string,
  activeIds: ReadonlySet<string>,
  cutoffMs: number,
): Promise<void> {
  let entries: string[];
  try {
    entries = await readdir(downloadsDir);
  } catch {
    return;
  }
  for (const name of entries) {
    const match = PART_FILE_PATTERN.exec(name);
    const id = match?.[1];
    if (!id || activeIds.has(id)) {
      continue;
    }
    const candidatePath = join(downloadsDir, name);
    try {
      const info = await stat(candidatePath);
      if (info.isFile() && info.mtimeMs < cutoffMs) {
        await unlink(candidatePath).catch(() => undefined);
      }
    } catch {
      // Best-effort orphan cleanup; file may already have been committed or removed.
    }
  }
}
