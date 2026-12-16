import type { EngineDomainMethods } from "./engineCommandTypes";
import type { EngineProtoClients } from "./engineProtoClients";
import {
  assertBoundedPayload,
  assertStreamChunkBounds,
} from "./engineWasmState";
import type { EngineWasmBackupExportOptions } from "./engineWasmTypes";
import type { EngineWorkflowMethods } from "./engineWorkflowTypes";
import { ErrorCode } from "./generated/tearleads/core/v1/rpc_pb";
import { TearleadsCoreError } from "./rpc";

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

function mapRestoreSummary(res: {
  readonly rebuiltFtsTables: bigint;
  readonly restoredBlobCount: bigint;
  readonly rowCount: bigint;
  readonly signingFingerprint?: string | undefined;
  readonly tableCount: bigint;
}) {
  return {
    rebuiltFtsTables: Number(res.rebuiltFtsTables),
    restoredBlobCount: Number(res.restoredBlobCount),
    rowCount: Number(res.rowCount),
    signingFingerprint: res.signingFingerprint ?? null,
    tableCount: Number(res.tableCount),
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

function createOneShotBackupProtoMethods(
  clients: EngineProtoClients,
): Pick<
  EngineDomainMethods,
  "exportBackup" | "inspectBackup" | "restoreBackup"
> {
  return {
    exportBackup(exportOpts) {
      const res = clients.backup.exportBackup(
        buildExportCommonFields(exportOpts),
      );
      return {
        blobBytes: Number(res.blobBytes),
        blobCount: Number(res.blobCount),
        bytes: res.archive,
        fileName: res.fileName,
        rowCount: Number(res.rowCount),
        tableCount: Number(res.tableCount),
      };
    },
    inspectBackup(archiveBytes, password) {
      assertBoundedPayload(archiveBytes, "backup archive");
      const res = clients.backup.inspectBackup({
        archive: archiveBytes,
        ...(password !== undefined ? { password } : {}),
      });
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
    },
    restoreBackup(archiveBytes, restoreOpts = {}) {
      assertBoundedPayload(archiveBytes, "backup archive");
      return mapRestoreSummary(
        clients.backup.restoreBackup({
          allowUnencrypted: restoreOpts.allowUnencrypted === true,
          archive: archiveBytes,
          ...(restoreOpts.password !== undefined
            ? { password: restoreOpts.password }
            : {}),
          ...(restoreOpts.trustDomain !== undefined
            ? { trustDomain: restoreOpts.trustDomain }
            : {}),
        }),
      );
    },
  };
}

function createStreamExportBackupProtoMethods(
  clients: EngineProtoClients,
): Pick<
  EngineWorkflowMethods,
  "beginBackupExport" | "readBackupExportChunk" | "finishBackupExport"
> {
  return {
    beginBackupExport(options) {
      const res = clients.backup.beginBackupExport({
        ...buildExportCommonFields(options),
        ...(options.chunkSizeBytes !== undefined
          ? {
              chunkSizeBytes: toOptionalUint32(
                options.chunkSizeBytes,
                "chunkSizeBytes",
              ),
            }
          : {}),
      });
      return {
        blobBytes: Number(res.blobBytes),
        blobCount: Number(res.blobCount),
        chunkCount: res.chunkCount,
        chunkSizeBytes: res.chunkSizeBytes,
        fileName: res.fileName,
        rowCount: Number(res.rowCount),
        sessionId: res.sessionId,
        tableCount: Number(res.tableCount),
        totalBytes: Number(res.totalBytes),
      };
    },
    finishBackupExport(sessionId) {
      const res = clients.backup.finishBackupExport({ sessionId });
      return {
        bytesRead: Number(res.bytesRead),
        completed: res.completed,
        fileName: res.fileName,
        sessionId: res.sessionId,
        totalBytes: Number(res.totalBytes),
      };
    },
    readBackupExportChunk(sessionId, chunkIndex) {
      const res = clients.backup.readBackupExportChunk({
        ...(chunkIndex !== undefined
          ? { chunkIndex: toOptionalUint32(chunkIndex, "chunkIndex") }
          : {}),
        sessionId,
      });
      return {
        byteLength: res.byteLength,
        bytes: res.data,
        bytesRead: Number(res.bytesRead),
        chunkIndex: res.chunkIndex,
        done: res.done,
        sessionId: res.sessionId,
        totalBytes: Number(res.totalBytes),
      };
    },
  };
}

function createStreamRestoreBackupProtoMethods(
  clients: EngineProtoClients,
): Pick<
  EngineWorkflowMethods,
  | "abortBackupSession"
  | "appendBackupRestoreChunk"
  | "beginBackupRestore"
  | "finishBackupRestore"
> {
  return {
    abortBackupSession(sessionId) {
      const res = clients.backup.abortBackupSession({ sessionId });
      return { aborted: res.aborted, sessionId: res.sessionId };
    },
    appendBackupRestoreChunk(sessionId, bytes, chunkIndex) {
      assertStreamChunkBounds(bytes);
      const res = clients.backup.appendBackupRestoreChunk({
        ...(chunkIndex !== undefined
          ? { chunkIndex: toOptionalUint32(chunkIndex, "chunkIndex") }
          : {}),
        data: bytes,
        sessionId,
      });
      return {
        byteLength: res.byteLength,
        chunkIndex: res.chunkIndex,
        sessionId: res.sessionId,
        totalBytesReceived: Number(res.totalBytesReceived),
      };
    },
    beginBackupRestore(options) {
      const res = clients.backup.beginBackupRestore({
        allowUnencrypted: options?.allowUnencrypted === true,
        ...(options?.password !== undefined
          ? { password: options.password }
          : {}),
        ...(options?.totalBytes !== undefined
          ? {
              totalBytes: toOptionalBigInt(
                options.totalBytes,
                "totalBytes",
                true,
              ),
            }
          : {}),
        ...(options?.trustDomain !== undefined
          ? { trustDomain: options.trustDomain }
          : {}),
      });
      return { sessionId: res.sessionId };
    },
    finishBackupRestore(sessionId) {
      return mapRestoreSummary(
        clients.backup.finishBackupRestore({ sessionId }),
      );
    },
  };
}

export function createBackupProtoMethods(clients: EngineProtoClients) {
  return {
    ...createOneShotBackupProtoMethods(clients),
    ...createStreamExportBackupProtoMethods(clients),
    ...createStreamRestoreBackupProtoMethods(clients),
  };
}
