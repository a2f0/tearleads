import { randomBytes } from "node:crypto";
import { closeSync, unlinkSync } from "node:fs";
import {
  type FileHandle,
  link,
  mkdir,
  open,
  readdir,
  rename,
  stat,
  unlink,
} from "node:fs/promises";
import { extname, join } from "node:path";
import { NativeBridgeStatusError } from "./nativeScopedLock";
import { sanitizeDownloadFileName } from "./saveFileHandler";

const MAX_ACTIVE_SAVE_FILE_STREAMS = 8;
export const MAX_SAVE_FILE_STREAM_CHUNK_BYTES = 16 * 1024 * 1024;
const SAVE_FILE_STREAM_IDLE_TTL_MS = 5 * 60 * 1000;
const MAX_DECONFLICT_ATTEMPTS = 10_000;
const STREAM_ID_PATTERN = /^[0-9a-f]{32}$/u;
const PART_FILE_PATTERN = /^\.tearleads-download-([0-9a-f]{32})\.part$/u;

type SaveFileStreamErrorCode =
  "invalid_stream_id" | "stream_not_found" | "too_many_streams";

class SaveFileStreamError extends NativeBridgeStatusError<SaveFileStreamErrorCode> {
  constructor(code: SaveFileStreamErrorCode, message: string, status: number) {
    super("SaveFileStreamError", code, message, status);
  }
}

interface ActiveSaveStream {
  closed: boolean;
  readonly fileName: string;
  readonly handle: FileHandle;
  lastActivityMs: number;
  readonly partPath: string;
  queue: Promise<void>;
}

export interface SaveFileStreamManagerOptions {
  readonly downloadsDir: string;
  readonly idleTtlMs?: number | undefined;
  readonly linkFile?:
    | ((existingPath: string, newPath: string) => Promise<void>)
    | undefined;
  readonly maxActiveSessions?: number | undefined;
  readonly now?: (() => number) | undefined;
  readonly onRevealDownload?: ((path: string) => void) | undefined;
}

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

async function writeAllBytes(
  handle: FileHandle,
  bytes: Uint8Array,
): Promise<void> {
  let offset = 0;
  while (offset < bytes.byteLength) {
    const { bytesWritten } = await handle.write(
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

async function reserveCandidateExclusively(
  candidate: string,
): Promise<boolean> {
  try {
    const reserved = await open(candidate, "wx", 0o600);
    await reserved.close();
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

async function commitPartFileUniquely(
  downloadsDir: string,
  fileName: string,
  partPath: string,
  linkFile: (existingPath: string, newPath: string) => Promise<void>,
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

function assertValidStreamId(streamId: string): void {
  if (!STREAM_ID_PATTERN.test(streamId)) {
    throw new SaveFileStreamError(
      "invalid_stream_id",
      "Invalid file-save stream id.",
      400,
    );
  }
}

async function sweepOrphanedPartFiles(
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

/**
 * Main-process manager for chunked streaming file downloads in Electrobun.
 * Writes each incoming chunk sequentially into an owner-only `.part` file
 * inside `downloadsDir` and commits it atomically on finish without buffering
 * the archive in JS memory.
 */
export class SaveFileStreamManager {
  private readonly downloadsDir: string;
  private readonly idleTtlMs: number;
  private readonly linkFile: (
    existingPath: string,
    newPath: string,
  ) => Promise<void>;
  private readonly maxActiveSessions: number;
  private readonly now: () => number;
  private readonly onRevealDownload: ((path: string) => void) | undefined;
  private pendingBegins = 0;
  private readonly sessions = new Map<string, ActiveSaveStream>();

  constructor(options: SaveFileStreamManagerOptions) {
    this.downloadsDir = options.downloadsDir;
    this.idleTtlMs = options.idleTtlMs ?? SAVE_FILE_STREAM_IDLE_TTL_MS;
    this.linkFile = options.linkFile ?? link;
    this.maxActiveSessions =
      options.maxActiveSessions ?? MAX_ACTIVE_SAVE_FILE_STREAMS;
    this.now = options.now ?? Date.now;
    this.onRevealDownload = options.onRevealDownload;
  }

  async begin(rawFileName: string): Promise<{ readonly streamId: string }> {
    await this.sweepExpiredSessions();
    if (this.sessions.size + this.pendingBegins >= this.maxActiveSessions) {
      throw new SaveFileStreamError(
        "too_many_streams",
        "Too many active file-save streams.",
        429,
      );
    }

    // Reserve the slot synchronously before awaiting filesystem I/O so
    // concurrent `begin()` calls cannot overshoot `maxActiveSessions`.
    this.pendingBegins += 1;
    try {
      const fileName = sanitizeDownloadFileName(rawFileName);
      await mkdir(this.downloadsDir, { recursive: true });
      const streamId = randomBytes(16).toString("hex");
      const partPath = join(
        this.downloadsDir,
        `.tearleads-download-${streamId}.part`,
      );
      const handle = await open(partPath, "wx", 0o600);
      this.sessions.set(streamId, {
        closed: false,
        fileName,
        handle,
        lastActivityMs: this.now(),
        partPath,
        queue: Promise.resolve(),
      });
      return { streamId };
    } finally {
      this.pendingBegins -= 1;
    }
  }

  async appendChunk(streamId: string, bytes: Uint8Array): Promise<void> {
    assertValidStreamId(streamId);
    const session = this.requireActiveSession(streamId);
    await this.enqueue(session, async () => {
      if (session.closed) {
        throw new SaveFileStreamError(
          "stream_not_found",
          "Unknown or closed file-save stream.",
          404,
        );
      }
      session.lastActivityMs = this.now();
      if (bytes.byteLength === 0) {
        return;
      }
      try {
        await writeAllBytes(session.handle, bytes);
      } catch (error) {
        // A failed write may leave a truncated chunk in `.part`; invalidate
        // and unlink the session immediately so a later finish cannot commit a
        // corrupt archive.
        session.closed = true;
        this.sessions.delete(streamId);
        await session.handle.close().catch(() => undefined);
        await unlink(session.partPath).catch(() => undefined);
        throw error;
      }
    });
  }

  async finish(streamId: string): Promise<{ readonly path: string }> {
    assertValidStreamId(streamId);
    const session = this.requireActiveSession(streamId);
    let finalPath = "";
    await this.enqueue(session, async () => {
      if (session.closed) {
        throw new SaveFileStreamError(
          "stream_not_found",
          "Unknown or closed file-save stream.",
          404,
        );
      }
      session.closed = true;
      this.sessions.delete(streamId);
      try {
        await session.handle.close();
        finalPath = await commitPartFileUniquely(
          this.downloadsDir,
          session.fileName,
          session.partPath,
          this.linkFile,
        );
      } catch (error) {
        await session.handle.close().catch(() => undefined);
        await unlink(session.partPath).catch(() => undefined);
        throw error;
      }
    });

    this.revealBestEffort(finalPath);
    return { path: finalPath };
  }

  async abort(streamId: string): Promise<void> {
    assertValidStreamId(streamId);
    const session = this.sessions.get(streamId);
    if (!session) {
      return;
    }
    await this.cleanupSession(streamId, session);
  }

  async close(): Promise<void> {
    const entries = [...this.sessions.entries()];
    await Promise.allSettled(
      entries.map(([streamId, session]) =>
        this.cleanupSession(streamId, session),
      ),
    );
  }

  closeSync(): void {
    const entries = [...this.sessions.entries()];
    this.sessions.clear();
    for (const [, session] of entries) {
      session.closed = true;
      try {
        closeSync(session.handle.fd);
      } catch {
        // Best-effort descriptor close during synchronous process exit.
      }
      try {
        unlinkSync(session.partPath);
      } catch {
        // Best-effort temp-file cleanup during synchronous process exit.
      }
    }
  }

  private requireActiveSession(streamId: string): ActiveSaveStream {
    const session = this.sessions.get(streamId);
    if (!session || session.closed) {
      throw new SaveFileStreamError(
        "stream_not_found",
        "Unknown or closed file-save stream.",
        404,
      );
    }
    return session;
  }

  private enqueue(
    session: ActiveSaveStream,
    task: () => Promise<void>,
  ): Promise<void> {
    const run = session.queue.then(task);
    session.queue = run.catch(() => undefined);
    return run;
  }

  private async cleanupSession(
    streamId: string,
    session: ActiveSaveStream,
  ): Promise<void> {
    session.closed = true;
    this.sessions.delete(streamId);
    await session.queue.catch(() => undefined);
    await session.handle.close().catch(() => undefined);
    await unlink(session.partPath).catch(() => undefined);
  }

  private async sweepExpiredSessions(): Promise<void> {
    const cutoff = this.now() - this.idleTtlMs;
    const expired = [...this.sessions.entries()].filter(
      ([, session]) => session.lastActivityMs < cutoff,
    );
    await Promise.allSettled(
      expired.map(([streamId, session]) =>
        this.cleanupSession(streamId, session),
      ),
    );
    await sweepOrphanedPartFiles(
      this.downloadsDir,
      new Set(this.sessions.keys()),
      cutoff,
    );
  }

  private revealBestEffort(path: string): void {
    if (!this.onRevealDownload) {
      return;
    }
    try {
      this.onRevealDownload(path);
    } catch (error) {
      console.error("electrobun: failed to reveal streamed download", error);
    }
  }
}
