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
import { createServiceRpcBinder } from "./engineProtoRpc";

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

export function createBackupProtoBindings() {
  const backup = createServiceRpcBinder("backup");
  return backup.bind<EngineBackupMethods>()({
    abortBackupSession: [
      (sessionId) => ({ sessionId }),
      (res) => ({ aborted: res.aborted, sessionId: res.sessionId }),
    ],
    appendBackupRestoreChunk: [
      buildAppendRestoreChunkRequest,
      mapAppendRestoreChunkResponse,
    ],
    beginBackupExport: [buildBeginExportRequest, mapBeginExportResponse],
    beginBackupRestore: [
      buildBeginRestoreRequest,
      (res) => ({ sessionId: res.sessionId }),
    ],
    exportBackup: [buildExportCommonFields, mapExportBackupResponse],
    finishBackupExport: [
      (sessionId) => ({ sessionId }),
      mapFinishExportResponse,
    ],
    finishBackupRestore: [(sessionId) => ({ sessionId }), mapRestoreSummary],
    inspectBackup: [
      (archiveBytes, password) => {
        assertBoundedPayload(archiveBytes, "backup archive");
        return {
          archive: archiveBytes,
          ...(password !== undefined ? { password } : {}),
        };
      },
      mapInspectBackupResponse,
    ],
    readBackupExportChunk: [
      buildReadExportChunkRequest,
      mapReadExportChunkResponse,
    ],
    restoreBackup: [buildRestoreRequest, mapRestoreSummary],
  });
}
