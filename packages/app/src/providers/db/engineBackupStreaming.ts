import {
  BACKUP_MIME_TYPE,
  type BackupByteSource,
  type BackupProgress,
  type BackupSummary,
  type BlobBytes,
  type EngineClient,
  type FileSaver,
  saveFileStreamToSaver,
} from "@tearleads/client-sdk";

export const ENGINE_BACKUP_STREAM_CHUNK_BYTES = 256 * 1024;

export interface EngineStreamingExportInput {
  readonly databaseId: string | null;
  readonly onProgress?: ((progress: BackupProgress) => void) | undefined;
  readonly password?: string | undefined;
  readonly signingFingerprint: string;
  readonly userAgent?: string | undefined;
}

export interface EngineStreamingExportResult {
  readonly bytes: BlobBytes;
  readonly fileName: string;
  readonly summary: BackupSummary;
}

export interface EngineStreamingExportToFileInput
  extends EngineStreamingExportInput {
  readonly fileSaver: FileSaver;
  readonly mimeType?: string | null | undefined;
}

export interface EngineStreamingExportToFileResult {
  readonly cancelled: boolean;
  readonly fileName: string;
  readonly summary: BackupSummary;
}

export interface EngineStreamingRestoreInput {
  readonly onProgress?: ((progress: BackupProgress) => void) | undefined;
  readonly password?: string | undefined;
  readonly source: BackupByteSource;
  readonly trustDomain?: string | undefined;
}

function defaultUserAgent(): string | undefined {
  if (
    typeof navigator !== "object" ||
    typeof navigator.userAgent !== "string"
  ) {
    return undefined;
  }
  return navigator.userAgent.length > 0 ? navigator.userAgent : undefined;
}

function normalizePassword(password: string | undefined): string | undefined {
  return password && password.length > 0 ? password : undefined;
}

async function abortBackupSessionBestEffort(
  client: EngineClient,
  sessionId: string,
): Promise<void> {
  try {
    await client.dispatch({ method: "abortBackupSession", sessionId });
  } catch {
    // Best-effort cleanup of staged backup chunks after a failed stream.
  }
}

function toArrayBufferBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  if (
    bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
  ) {
    return bytes as Uint8Array<ArrayBuffer>;
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

async function* iterateBackupExportChunks(input: {
  readonly chunkCount: number;
  readonly client: EngineClient;
  readonly encrypted: boolean;
  readonly onProgress?: ((progress: BackupProgress) => void) | undefined;
  readonly sessionId: string;
  readonly totalBytes: number;
}): AsyncGenerator<Uint8Array<ArrayBuffer>> {
  const { chunkCount, client, encrypted, onProgress, sessionId, totalBytes } =
    input;
  let offset = 0;
  for (let chunkIndex = 0; chunkIndex < chunkCount; chunkIndex += 1) {
    const readPayload = await client.dispatch({
      chunkIndex,
      method: "readBackupExportChunk",
      sessionId,
    });
    if (readPayload.kind !== "backupExportChunk") {
      throw new Error(
        `Unexpected Rust engine readBackupExportChunk response kind: ${readPayload.kind}`,
      );
    }
    const chunk = readPayload.result;
    if (chunk.sessionId !== sessionId || chunk.chunkIndex !== chunkIndex) {
      throw new Error(
        `Unexpected Rust engine backup export chunk metadata (expected session ${sessionId} chunk ${chunkIndex}, received session ${chunk.sessionId} chunk ${chunk.chunkIndex}).`,
      );
    }
    if (offset + chunk.bytes.byteLength > totalBytes) {
      throw new Error(
        "Rust engine backup export chunk exceeded declared totalBytes.",
      );
    }
    offset += chunk.bytes.byteLength;
    onProgress?.({
      current: chunk.bytesRead,
      phase: encrypted ? "encrypting" : "database",
      total: Math.max(1, totalBytes),
    });
    yield toArrayBufferBytes(chunk.bytes);
    if (chunk.done) break;
  }
  if (offset !== totalBytes) {
    throw new Error(
      `Incomplete Rust engine backup export stream: received ${offset} of ${totalBytes} bytes.`,
    );
  }
}

async function beginBackupExportSession(
  client: EngineClient,
  input: EngineStreamingExportInput,
) {
  const password = normalizePassword(input.password);
  const userAgent = input.userAgent ?? defaultUserAgent();
  const commonOptions = {
    chunkSizeBytes: ENGINE_BACKUP_STREAM_CHUNK_BYTES,
    ...(input.databaseId ? { databaseId: input.databaseId } : {}),
    includeBlobs: true,
    signingFingerprint: input.signingFingerprint,
    ...(userAgent ? { userAgent } : {}),
  };

  input.onProgress?.({ current: 0, phase: "preparing", total: 1 });

  const beginPayload = await client.dispatch({
    method: "beginBackupExport",
    options: password
      ? { ...commonOptions, password }
      : { ...commonOptions, allowUnencrypted: true },
  });
  if (beginPayload.kind !== "backupExportStarted") {
    throw new Error(
      `Unexpected Rust engine beginBackupExport response kind: ${beginPayload.kind}`,
    );
  }
  const begin = beginPayload.result;
  return {
    begin,
    encrypted: password !== undefined,
    summary: {
      blobBytes: begin.blobBytes,
      blobCount: begin.blobCount,
      missingBlobCount: 0,
      rowCount: begin.rowCount,
      tableCount: begin.tableCount,
    } satisfies BackupSummary,
  };
}

/**
 * Streams a `.tbu` v19 local backup from `EngineClient` straight into
 * `input.fileSaver` chunk by chunk (`beginBackupExport` ->
 * `readBackupExportChunk` async iterable -> `finishBackupExport`) without
 * allocating a single contiguous `Uint8Array(totalBytes)` in JS memory when
 * `fileSaver.saveFileStream` is implemented. Aborts the staged session on any
 * error or if the platform save dialog is dismissed before consuming the stream.
 */
export async function exportLocalBackupToFileSaver(
  client: EngineClient,
  input: EngineStreamingExportToFileInput,
): Promise<EngineStreamingExportToFileResult> {
  let sessionId: string | null = null;
  let completed = false;
  try {
    const { begin, encrypted, summary } = await beginBackupExportSession(
      client,
      input,
    );
    sessionId = begin.sessionId;
    const activeSessionId = sessionId;

    let streamCompleted = false;
    const chunks = (async function* (): AsyncGenerator<
      Uint8Array<ArrayBuffer>
    > {
      for await (const chunk of iterateBackupExportChunks({
        chunkCount: begin.chunkCount,
        client,
        encrypted,
        onProgress: input.onProgress,
        sessionId: activeSessionId,
        totalBytes: begin.totalBytes,
      })) {
        yield chunk;
      }
      streamCompleted = true;
    })();

    await saveFileStreamToSaver(input.fileSaver, {
      chunks,
      fileName: begin.fileName,
      mimeType: input.mimeType ?? BACKUP_MIME_TYPE,
      totalBytes: begin.totalBytes,
    });

    if (!streamCompleted) {
      await abortBackupSessionBestEffort(client, activeSessionId);
      completed = true;
      return { cancelled: true, fileName: begin.fileName, summary };
    }

    const finishPayload = await client.dispatch({
      method: "finishBackupExport",
      sessionId: activeSessionId,
    });
    if (finishPayload.kind !== "backupExportFinished") {
      throw new Error(
        `Unexpected Rust engine finishBackupExport response kind: ${finishPayload.kind}`,
      );
    }
    completed = true;

    return { cancelled: false, fileName: begin.fileName, summary };
  } catch (error: unknown) {
    if (sessionId !== null && !completed) {
      await abortBackupSessionBestEffort(client, sessionId);
    }
    throw error;
  }
}

async function appendAllBackupRestoreChunks(input: {
  readonly client: EngineClient;
  readonly encrypted: boolean;
  readonly onProgress?: ((progress: BackupProgress) => void) | undefined;
  readonly sessionId: string;
  readonly source: BackupByteSource;
}): Promise<void> {
  const { client, encrypted, onProgress, sessionId, source } = input;
  let offset = 0;
  let chunkIndex = 0;
  while (offset < source.byteLength) {
    const byteLength = Math.min(
      ENGINE_BACKUP_STREAM_CHUNK_BYTES,
      source.byteLength - offset,
    );
    const chunk = await source.read(offset, byteLength);
    if (chunk.byteLength !== byteLength) {
      throw new Error("Backup byte source returned an incomplete read.");
    }
    const appendPayload = await client.dispatch({
      bytes: chunk,
      chunkIndex,
      method: "appendBackupRestoreChunk",
      sessionId,
    });
    if (appendPayload.kind !== "backupRestoreChunkAppended") {
      throw new Error(
        `Unexpected Rust engine appendBackupRestoreChunk response kind: ${appendPayload.kind}`,
      );
    }
    offset += byteLength;
    chunkIndex += 1;
    onProgress?.({
      current: offset,
      phase: encrypted ? "decrypting" : "restoring",
      total: source.byteLength,
    });
  }
}

/**
 * Exports a `.tbu` v19 local backup through `EngineClient`'s stateful chunked
 * streaming commands (`beginBackupExport` -> `readBackupExportChunk` loop ->
 * `finishBackupExport`), aborting the staged session on any failure.
 */
export async function exportLocalBackupViaEngineClient(
  client: EngineClient,
  input: EngineStreamingExportInput,
): Promise<EngineStreamingExportResult> {
  let sessionId: string | null = null;
  let completed = false;
  try {
    const { begin, encrypted, summary } = await beginBackupExportSession(
      client,
      input,
    );
    sessionId = begin.sessionId;

    const bytes: BlobBytes = new Uint8Array(begin.totalBytes);
    let offset = 0;
    for await (const chunk of iterateBackupExportChunks({
      chunkCount: begin.chunkCount,
      client,
      encrypted,
      onProgress: input.onProgress,
      sessionId,
      totalBytes: begin.totalBytes,
    })) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }

    const finishPayload = await client.dispatch({
      method: "finishBackupExport",
      sessionId,
    });
    if (finishPayload.kind !== "backupExportFinished") {
      throw new Error(
        `Unexpected Rust engine finishBackupExport response kind: ${finishPayload.kind}`,
      );
    }
    completed = true;

    return { bytes, fileName: begin.fileName, summary };
  } catch (error: unknown) {
    if (sessionId !== null && !completed) {
      await abortBackupSessionBestEffort(client, sessionId);
    }
    throw error;
  }
}

/**
 * Whether the app opens on a new root folder at its next start, beside the
 * restored one. Until the user signs in, this device has not checked which root
 * is theirs.
 */
export async function hidesRestoredFolders(
  client: EngineClient,
  identityTrustDomain: string,
  rootSigningPublicKey?: string | null | undefined,
): Promise<boolean> {
  const known = await client.dispatch({
    input: {
      identityTrustDomain,
      organizationId: null,
      ownerUserId: null,
      ...(rootSigningPublicKey ? { rootSigningPublicKey } : {}),
    },
    method: "getOrganizationRoot",
  });
  if (
    known.kind !== "organizationRoot" ||
    known.root.rootContainerId !== null ||
    known.root.localRootContainerId !== null
  ) {
    return false;
  }
  const restored = await client.dispatch({ method: "listContainers" });
  return (
    restored.kind === "containers" &&
    restored.containers.some(({ parentId }) => parentId === null)
  );
}

export interface EngineStreamingRestoreResult {
  /** Moves and links that waited in the backup to be synced, and were left out. */
  readonly droppedMoveCount: number;
  /** Files that waited to be uploaded, and were left out as the backup lacks them. */
  readonly droppedFileCount: number;
  readonly summary: BackupSummary;
}

/**
 * Restores a `.tbu` v19 local backup through `EngineClient`'s stateful chunked
 * streaming commands (`beginBackupRestore` -> `appendBackupRestoreChunk` loop
 * -> `finishBackupRestore`), aborting the staged session on any failure.
 */
export async function restoreLocalBackupViaEngineClient(
  client: EngineClient,
  input: EngineStreamingRestoreInput,
): Promise<EngineStreamingRestoreResult> {
  const { source } = input;
  if (source.byteLength <= 0) {
    throw new Error("Backup archive is empty.");
  }
  const password = normalizePassword(input.password);
  input.onProgress?.({ current: 0, phase: "preparing", total: 1 });

  let sessionId: string | null = null;
  let completed = false;
  try {
    const beginPayload = await client.dispatch({
      method: "beginBackupRestore",
      options: {
        ...(password ? { password } : { allowUnencrypted: true }),
        totalBytes: source.byteLength,
        ...(input.trustDomain ? { trustDomain: input.trustDomain } : {}),
      },
    });
    if (beginPayload.kind !== "backupRestoreStarted") {
      throw new Error(
        `Unexpected Rust engine beginBackupRestore response kind: ${beginPayload.kind}`,
      );
    }
    sessionId = beginPayload.result.sessionId;

    await appendAllBackupRestoreChunks({
      client,
      encrypted: password !== undefined,
      onProgress: input.onProgress,
      sessionId,
      source,
    });
    input.onProgress?.({
      current: source.byteLength,
      phase: "restoring",
      total: source.byteLength,
    });

    const finishPayload = await client.dispatch({
      method: "finishBackupRestore",
      sessionId,
    });
    if (finishPayload.kind !== "backupRestored") {
      throw new Error(
        `Unexpected Rust engine finishBackupRestore response kind: ${finishPayload.kind}`,
      );
    }
    completed = true;

    // `EngineWasmBackupRestoreResult` reports restored row/table/blob counts
    // without restored byte totals or missing-blob counts.
    const {
      droppedFileCount,
      droppedMoveCount,
      restoredBlobCount,
      rowCount,
      tableCount,
    } = finishPayload.result;
    return {
      droppedFileCount,
      droppedMoveCount,
      summary: {
        blobBytes: 0,
        blobCount: restoredBlobCount,
        missingBlobCount: 0,
        rowCount,
        tableCount,
      },
    };
  } catch (error: unknown) {
    if (sessionId !== null && !completed) {
      await abortBackupSessionBestEffort(client, sessionId);
    }
    throw error;
  }
}
