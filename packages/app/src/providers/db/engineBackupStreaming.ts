import type {
  BackupByteSource,
  BackupProgress,
  BackupSummary,
  BlobBytes,
  EngineClient,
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

async function readAllBackupExportChunks(input: {
  readonly chunkCount: number;
  readonly client: EngineClient;
  readonly encrypted: boolean;
  readonly onProgress?: ((progress: BackupProgress) => void) | undefined;
  readonly sessionId: string;
  readonly totalBytes: number;
}): Promise<BlobBytes> {
  const { chunkCount, client, encrypted, onProgress, sessionId, totalBytes } =
    input;
  const bytes: BlobBytes = new Uint8Array(totalBytes);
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
    if (offset + chunk.bytes.byteLength > bytes.byteLength) {
      throw new Error(
        "Rust engine backup export chunk exceeded declared totalBytes.",
      );
    }
    bytes.set(chunk.bytes, offset);
    offset += chunk.bytes.byteLength;
    onProgress?.({
      current: chunk.bytesRead,
      phase: encrypted ? "encrypting" : "database",
      total: Math.max(1, totalBytes),
    });
    if (chunk.done) break;
  }
  if (offset !== totalBytes) {
    throw new Error(
      `Incomplete Rust engine backup export stream: received ${offset} of ${totalBytes} bytes.`,
    );
  }
  return bytes;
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

  let sessionId: string | null = null;
  let completed = false;
  try {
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
    sessionId = begin.sessionId;

    const bytes = await readAllBackupExportChunks({
      chunkCount: begin.chunkCount,
      client,
      encrypted: password !== undefined,
      onProgress: input.onProgress,
      sessionId,
      totalBytes: begin.totalBytes,
    });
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

    return {
      bytes,
      fileName: begin.fileName,
      summary: {
        blobBytes: begin.blobBytes,
        blobCount: begin.blobCount,
        missingBlobCount: 0,
        rowCount: begin.rowCount,
        tableCount: begin.tableCount,
      },
    };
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
