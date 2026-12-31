import type { EngineDomainMethods } from "../engine/engineCommandTypes";
import type {
  EngineBackupStreamAppendChunkResult,
  EngineBackupStreamBeginExportOptions,
  EngineBackupStreamBeginExportResult,
  EngineBackupStreamBeginRestoreOptions,
  EngineBackupStreamFinishExportResult,
  EngineBackupStreamReadChunkResult,
  EngineWorkflowMethods,
} from "../engine/engineWorkflowTypes";
import {
  assertBoundedPayload,
  assertStreamChunkBounds,
} from "../engine-wasm/engineWasmState";
import type {
  EngineWasmBackupExportOptions,
  EngineWasmBackupExportResult,
  EngineWasmBackupInspectResult,
  EngineWasmBackupRestoreOptions,
  EngineWasmBackupRestoreResult,
} from "../engine-wasm/engineWasmTypes";
import { ErrorCode } from "../generated/tearleads/core/v1/rpc_pb";
import type {
  AppendBackupRestoreChunkResponse,
  BeginBackupExportResponse,
  ExportBackupResponse,
  FinishBackupExportResponse,
  InspectBackupResponse,
  ReadBackupExportChunkResponse,
} from "../generated/tearleads/engine/v1/backup_pb";
import { TearleadsCoreError } from "../rpc";
import type { AsyncifyMethods } from "../transport";
import type {
  AsyncEngineProtoClients,
  EngineProtoClients,
} from "./engineProtoClients";

export function toOptionalBigInt(
  value: number | undefined,
  field: string,
  nonNegative: boolean,
): bigint | undefined {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || (nonNegative && value < 0)) {
    throw new TearleadsCoreError(
      ErrorCode.INVALID_ARGUMENT,
      `'${field}' must be a ${nonNegative ? "non-negative " : ""}safe integer`,
    );
  }
  return BigInt(value);
}

export function toOptionalUint32(
  value: number | undefined,
  field: string,
): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isInteger(value) || value < 0 || value > 0xffff_ffff) {
    throw new TearleadsCoreError(
      ErrorCode.INVALID_ARGUMENT,
      `'${field}' must be a 32-bit unsigned integer`,
    );
  }
  return value;
}

function buildExportCommonFields(opts: EngineWasmBackupExportOptions) {
  return {
    allowUnencrypted: opts.allowUnencrypted === true,
    ...(opts.databaseId !== undefined ? { databaseId: opts.databaseId } : {}),
    ...(opts.includeBlobs !== undefined
      ? { includeBlobs: opts.includeBlobs }
      : {}),
    ...(opts.kdfIterations !== undefined
      ? { kdfIterations: toOptionalUint32(opts.kdfIterations, "kdfIterations") }
      : {}),
    ...(opts.password !== undefined ? { password: opts.password } : {}),
    ...(opts.signingFingerprint !== undefined
      ? { signingFingerprint: opts.signingFingerprint }
      : {}),
    ...(opts.userAgent !== undefined ? { userAgent: opts.userAgent } : {}),
  };
}

function buildBeginExportRequest(
  options: EngineBackupStreamBeginExportOptions,
) {
  return {
    ...buildExportCommonFields(options),
    ...(options.chunkSizeBytes !== undefined
      ? {
          chunkSizeBytes: toOptionalUint32(
            options.chunkSizeBytes,
            "chunkSizeBytes",
          ),
        }
      : {}),
  };
}

function buildRestoreRequest(
  archiveBytes: Uint8Array,
  restoreOpts: EngineWasmBackupRestoreOptions = {},
) {
  assertBoundedPayload(archiveBytes, "backup archive");
  return {
    allowUnencrypted: restoreOpts.allowUnencrypted === true,
    archive: archiveBytes,
    ...(restoreOpts.password !== undefined
      ? { password: restoreOpts.password }
      : {}),
    ...(restoreOpts.trustDomain !== undefined
      ? { trustDomain: restoreOpts.trustDomain }
      : {}),
  };
}

function buildBeginRestoreRequest(
  options?: EngineBackupStreamBeginRestoreOptions,
) {
  return {
    allowUnencrypted: options?.allowUnencrypted === true,
    ...(options?.password !== undefined ? { password: options.password } : {}),
    ...(options?.totalBytes !== undefined
      ? {
          totalBytes: toOptionalBigInt(options.totalBytes, "totalBytes", true),
        }
      : {}),
    ...(options?.trustDomain !== undefined
      ? { trustDomain: options.trustDomain }
      : {}),
  };
}

function buildReadExportChunkRequest(sessionId: string, chunkIndex?: number) {
  return {
    ...(chunkIndex !== undefined
      ? { chunkIndex: toOptionalUint32(chunkIndex, "chunkIndex") }
      : {}),
    sessionId,
  };
}

function buildAppendRestoreChunkRequest(
  sessionId: string,
  bytes: Uint8Array,
  chunkIndex?: number,
) {
  assertStreamChunkBounds(bytes);
  return {
    ...(chunkIndex !== undefined
      ? { chunkIndex: toOptionalUint32(chunkIndex, "chunkIndex") }
      : {}),
    data: bytes,
    sessionId,
  };
}

function mapExportMetrics(res: {
  readonly blobBytes: bigint;
  readonly blobCount: bigint;
  readonly fileName: string;
  readonly rowCount: bigint;
  readonly tableCount: bigint;
}) {
  return {
    blobBytes: Number(res.blobBytes),
    blobCount: Number(res.blobCount),
    fileName: res.fileName,
    rowCount: Number(res.rowCount),
    tableCount: Number(res.tableCount),
  };
}

function mapExportBackupResponse(
  res: ExportBackupResponse,
): EngineWasmBackupExportResult {
  return { ...mapExportMetrics(res), bytes: res.archive };
}

function mapInspectBackupResponse(
  res: InspectBackupResponse,
): EngineWasmBackupInspectResult {
  return {
    blobBytes: Number(res.blobBytes),
    blobCount: Number(res.blobCount),
    createdAt: res.createdAt,
    encrypted: res.encrypted,
    format: res.format,
    rowCount: Number(res.rowCount),
    signingFingerprint: res.signingFingerprint ?? null,
    tableCount: Number(res.tableCount),
    version: res.version,
  };
}

function mapRestoreSummary(res: {
  readonly droppedFileCount: bigint;
  readonly droppedMoveCount: bigint;
  readonly rebuiltFtsTables: bigint;
  readonly restoredBlobCount: bigint;
  readonly rowCount: bigint;
  readonly signingFingerprint?: string | undefined;
  readonly tableCount: bigint;
}): EngineWasmBackupRestoreResult {
  return {
    droppedFileCount: Number(res.droppedFileCount),
    droppedMoveCount: Number(res.droppedMoveCount),
    rebuiltFtsTables: Number(res.rebuiltFtsTables),
    restoredBlobCount: Number(res.restoredBlobCount),
    rowCount: Number(res.rowCount),
    signingFingerprint: res.signingFingerprint ?? null,
    tableCount: Number(res.tableCount),
  };
}

function mapBeginExportResponse(
  res: BeginBackupExportResponse,
): EngineBackupStreamBeginExportResult {
  return {
    ...mapExportMetrics(res),
    chunkCount: res.chunkCount,
    chunkSizeBytes: res.chunkSizeBytes,
    sessionId: res.sessionId,
    totalBytes: Number(res.totalBytes),
  };
}

function mapExportProgress(res: {
  readonly bytesRead: bigint;
  readonly sessionId: string;
  readonly totalBytes: bigint;
}) {
  return {
    bytesRead: Number(res.bytesRead),
    sessionId: res.sessionId,
    totalBytes: Number(res.totalBytes),
  };
}

function mapFinishExportResponse(
  res: FinishBackupExportResponse,
): EngineBackupStreamFinishExportResult {
  return {
    ...mapExportProgress(res),
    completed: res.completed,
    fileName: res.fileName,
  };
}

function mapReadExportChunkResponse(
  res: ReadBackupExportChunkResponse,
): EngineBackupStreamReadChunkResult {
  return {
    ...mapExportProgress(res),
    byteLength: res.byteLength,
    bytes: res.data,
    chunkIndex: res.chunkIndex,
    done: res.done,
  };
}

function mapAppendRestoreChunkResponse(
  res: AppendBackupRestoreChunkResponse,
): EngineBackupStreamAppendChunkResult {
  return {
    byteLength: res.byteLength,
    chunkIndex: res.chunkIndex,
    sessionId: res.sessionId,
    totalBytesReceived: Number(res.totalBytesReceived),
  };
}

export type EngineProtoBackupMethodKey =
  | "exportBackup"
  | "inspectBackup"
  | "restoreBackup"
  | "abortBackupSession"
  | "appendBackupRestoreChunk"
  | "beginBackupExport"
  | "beginBackupRestore"
  | "finishBackupExport"
  | "finishBackupRestore"
  | "readBackupExportChunk";

type EngineBackupMethods = Pick<
  EngineDomainMethods & EngineWorkflowMethods,
  EngineProtoBackupMethodKey
>;

type AsyncBackupMethods = AsyncifyMethods<EngineBackupMethods>;

export function createBackupProtoMethods(
  clients: EngineProtoClients,
): EngineBackupMethods {
  return {
    abortBackupSession(sessionId) {
      const res = clients.backup.abortBackupSession({ sessionId });
      return { aborted: res.aborted, sessionId: res.sessionId };
    },
    appendBackupRestoreChunk(sessionId, bytes, chunkIndex) {
      return mapAppendRestoreChunkResponse(
        clients.backup.appendBackupRestoreChunk(
          buildAppendRestoreChunkRequest(sessionId, bytes, chunkIndex),
        ),
      );
    },
    beginBackupExport(options) {
      return mapBeginExportResponse(
        clients.backup.beginBackupExport(buildBeginExportRequest(options)),
      );
    },
    beginBackupRestore(options) {
      return {
        sessionId: clients.backup.beginBackupRestore(
          buildBeginRestoreRequest(options),
        ).sessionId,
      };
    },
    exportBackup(exportOpts) {
      return mapExportBackupResponse(
        clients.backup.exportBackup(buildExportCommonFields(exportOpts)),
      );
    },
    finishBackupExport(sessionId) {
      return mapFinishExportResponse(
        clients.backup.finishBackupExport({ sessionId }),
      );
    },
    finishBackupRestore(sessionId) {
      return mapRestoreSummary(
        clients.backup.finishBackupRestore({ sessionId }),
      );
    },
    inspectBackup(archiveBytes, password) {
      assertBoundedPayload(archiveBytes, "backup archive");
      return mapInspectBackupResponse(
        clients.backup.inspectBackup({
          archive: archiveBytes,
          ...(password !== undefined ? { password } : {}),
        }),
      );
    },
    readBackupExportChunk(sessionId, chunkIndex) {
      return mapReadExportChunkResponse(
        clients.backup.readBackupExportChunk(
          buildReadExportChunkRequest(sessionId, chunkIndex),
        ),
      );
    },
    restoreBackup(archiveBytes, restoreOpts) {
      return mapRestoreSummary(
        clients.backup.restoreBackup(
          buildRestoreRequest(archiveBytes, restoreOpts),
        ),
      );
    },
  };
}

export function createAsyncBackupProtoMethods(
  clients: AsyncEngineProtoClients,
): AsyncBackupMethods {
  return {
    async abortBackupSession(sessionId) {
      const res = await clients.backup.abortBackupSession({ sessionId });
      return { aborted: res.aborted, sessionId: res.sessionId };
    },
    async appendBackupRestoreChunk(sessionId, bytes, chunkIndex) {
      return mapAppendRestoreChunkResponse(
        await clients.backup.appendBackupRestoreChunk(
          buildAppendRestoreChunkRequest(sessionId, bytes, chunkIndex),
        ),
      );
    },
    async beginBackupExport(options) {
      return mapBeginExportResponse(
        await clients.backup.beginBackupExport(
          buildBeginExportRequest(options),
        ),
      );
    },
    async beginBackupRestore(options) {
      const res = await clients.backup.beginBackupRestore(
        buildBeginRestoreRequest(options),
      );
      return { sessionId: res.sessionId };
    },
    async exportBackup(exportOpts) {
      return mapExportBackupResponse(
        await clients.backup.exportBackup(buildExportCommonFields(exportOpts)),
      );
    },
    async finishBackupExport(sessionId) {
      return mapFinishExportResponse(
        await clients.backup.finishBackupExport({ sessionId }),
      );
    },
    async finishBackupRestore(sessionId) {
      return mapRestoreSummary(
        await clients.backup.finishBackupRestore({ sessionId }),
      );
    },
    async inspectBackup(archiveBytes, password) {
      assertBoundedPayload(archiveBytes, "backup archive");
      return mapInspectBackupResponse(
        await clients.backup.inspectBackup({
          archive: archiveBytes,
          ...(password !== undefined ? { password } : {}),
        }),
      );
    },
    async readBackupExportChunk(sessionId, chunkIndex) {
      return mapReadExportChunkResponse(
        await clients.backup.readBackupExportChunk(
          buildReadExportChunkRequest(sessionId, chunkIndex),
        ),
      );
    },
    async restoreBackup(archiveBytes, restoreOpts) {
      return mapRestoreSummary(
        await clients.backup.restoreBackup(
          buildRestoreRequest(archiveBytes, restoreOpts),
        ),
      );
    },
  };
}
