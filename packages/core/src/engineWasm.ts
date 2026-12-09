import {
  decodeBase64,
  decodeUtf8,
  encodeBase64,
  encodeUtf8,
  executeHostBlobJson,
  executeHostSqlJson,
} from "./engineWasmCodec";
import {
  decodeBackupExportResult,
  decodeBackupInspectResult,
  decodeBackupRestoreResult,
  decodeCalendarItems,
  decodeContainers,
  decodeDocuments,
  decodeMigrateResult,
  decodeReadDocumentResult,
  decodeSaveDocumentResult,
  decodeStringArray,
  decodeVersionInfo,
  optStringOrNull,
  reqNumber,
  reqString,
  unwrapEnvelope,
} from "./engineWasmDecoders";
import {
  assertAllowedImports,
  bindEngineExports,
  createWasiImports,
  defaultFillRandom,
} from "./engineWasmImports";
import {
  assertBoundedPayload,
  type EngineWasmHostState,
  EngineWasmTrappedError,
  INITIAL_ENGINE_WASM_HOST_STATE,
  invokeWasmCommandRaw,
  MAX_ENGINE_WASM_REQUEST_JSON_BYTES,
  readWasmMemorySlice,
  resolveBlobEncryptionConfig,
  type TearleadsEngineWasmExports,
  transitionEngineWasmHostState,
  writeWasmMemoryBuffer,
} from "./engineWasmState";
import { createEngineWasmSyncMethods } from "./engineWasmSyncDecoders";
import type {
  CreateEngineWasmHostOptions,
  EngineWasmBackupExportOptions,
  EngineWasmBackupExportResult,
  EngineWasmBackupInspectResult,
  EngineWasmBackupRestoreOptions,
  EngineWasmBackupRestoreResult,
  EngineWasmCalendarItem,
  EngineWasmContainerInput,
  EngineWasmContainerSummary,
  EngineWasmDocumentSummary,
  EngineWasmHost,
  EngineWasmMigrateResult,
  EngineWasmReadDocumentResult,
  EngineWasmSaveDocumentInput,
  EngineWasmSaveDocumentResult,
  EngineWasmVersionInfo,
} from "./engineWasmTypes";

export type {
  EngineWasmBlobStore,
  EngineWasmSqliteDatabase,
} from "./engineWasmCodec";
export type {
  EngineWasmHostEvent,
  EngineWasmHostState,
  TearleadsEngineWasmExports,
} from "./engineWasmState";
export {
  EngineWasmTrappedError,
  INITIAL_ENGINE_WASM_HOST_STATE,
  transitionEngineWasmHostState,
} from "./engineWasmState";
export type {
  EngineWasmHostEffect,
  EngineWasmPendingDocumentSync,
  EngineWasmRealtimeState,
  EngineWasmSyncConfig,
  EngineWasmSyncHttpHeader,
  EngineWasmSyncHttpResponse,
  EngineWasmSyncLifecycle,
  EngineWasmSyncLoginWsTicket,
  EngineWasmSyncSessionInput,
  EngineWasmSyncStatus,
} from "./engineWasmSyncTypes";
export type {
  CreateEngineWasmHostOptions,
  EngineWasmAttachmentInput,
  EngineWasmBackupExportCommonOptions,
  EngineWasmBackupExportOptions,
  EngineWasmBackupExportResult,
  EngineWasmBackupInspectResult,
  EngineWasmBackupRestoreOptions,
  EngineWasmBackupRestoreResult,
  EngineWasmBlobEncryption,
  EngineWasmCalendarItem,
  EngineWasmContainerInput,
  EngineWasmContainerSummary,
  EngineWasmDocumentSummary,
  EngineWasmHost,
  EngineWasmMigrateResult,
  EngineWasmReadDocumentResult,
  EngineWasmSaveDocumentInput,
  EngineWasmSaveDocumentResult,
  EngineWasmVersionInfo,
} from "./engineWasmTypes";

class EngineWasmHostImpl {
  private readonly nowMs: () => number;
  private readonly fillRandom: (dest: Uint8Array) => void;
  private readonly runtimePeerSeed: string;
  private hostState: EngineWasmHostState = INITIAL_ENGINE_WASM_HOST_STATE;
  private lastHostLen = 0;
  private takeWasiStderr: () => string = () => "";

  constructor(private readonly options: CreateEngineWasmHostOptions) {
    if (typeof options.database.changes !== "function") {
      throw new Error(
        "EngineWasmSqliteDatabase must implement changes(total) for tearleads-engine-wasm.",
      );
    }
    const compiled =
      options.wasmModule instanceof WebAssembly.Module
        ? options.wasmModule
        : new WebAssembly.Module(options.wasmModule);
    assertAllowedImports(compiled);
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.fillRandom = options.fillRandomBytes ?? defaultFillRandom;
    this.runtimePeerSeed =
      options.runtimePeerSeed && options.runtimePeerSeed.length > 0
        ? options.runtimePeerSeed
        : crypto.randomUUID();
    const blobEnc = resolveBlobEncryptionConfig(
      options.blobEncryption,
      this.fillRandom,
    );
    try {
      const instance = new WebAssembly.Instance(compiled, this.buildImports());
      this.hostState = transitionEngineWasmHostState(this.hostState, {
        exports: bindEngineExports(instance),
        type: "INITIALIZED",
      });
      this.callJson("installBlobKey", {
        blobKeyBase64: encodeBase64(blobEnc.key),
        blobNamespace: blobEnc.namespace,
      });
    } catch (error: unknown) {
      this.dispose();
      throw error;
    } finally {
      blobEnc.key.fill(0);
    }
  }

  get state(): EngineWasmHostState {
    return this.hostState;
  }

  version(): EngineWasmVersionInfo {
    return decodeVersionInfo(this.callJson("version", {}));
  }

  migrateSchema(): EngineWasmMigrateResult {
    return decodeMigrateResult(this.callJson("migrateSchema", {}));
  }

  upsertContainer(params: EngineWasmContainerInput): { readonly id: string } {
    const res = this.callJson("upsertContainer", { ...params });
    return { id: reqString(res, "id", "upsertContainer") };
  }

  listContainers(
    organizationId?: string,
  ): ReadonlyArray<EngineWasmContainerSummary> {
    return decodeContainers(
      this.callJson(
        "listContainers",
        organizationId !== undefined ? { organizationId } : {},
      ),
    );
  }

  saveDocument(
    params: EngineWasmSaveDocumentInput,
  ): EngineWasmSaveDocumentResult {
    return decodeSaveDocumentResult(
      this.callJson("saveDocument", {
        ...params,
        runtimePeerSeed: params.runtimePeerSeed ?? this.runtimePeerSeed,
      }),
    );
  }

  readDocument(localId: string): EngineWasmReadDocumentResult {
    return decodeReadDocumentResult(this.callJson("readDocument", { localId }));
  }

  listDocuments(containerId: string): ReadonlyArray<EngineWasmDocumentSummary> {
    return decodeDocuments(this.callJson("listDocuments", { containerId }));
  }

  searchDocuments(query: string, limit?: number): ReadonlyArray<string> {
    const res = this.callJson("searchDocuments", {
      query,
      ...(limit !== undefined ? { limit } : {}),
    });
    return decodeStringArray(res, "localIds", "searchDocuments");
  }

  queryCalendar(
    startDate: string,
    endDate: string,
  ): ReadonlyArray<EngineWasmCalendarItem> {
    return decodeCalendarItems(
      this.callJson("queryCalendar", { endDate, startDate }),
    );
  }

  writeBlob(
    storageKey: string,
    bytes: Uint8Array,
  ): { readonly byteLength: number } {
    assertBoundedPayload(bytes, "blob payload");
    const res = this.callJson("writeBlob", {
      dataBase64: encodeBase64(bytes),
      storageKey,
    });
    return { byteLength: reqNumber(res, "byteLength", "writeBlob") };
  }

  readBlob(storageKey: string): Uint8Array | null {
    const res = this.callJson("readBlob", { storageKey });
    const raw = optStringOrNull(res, "dataBase64", "readBlob");
    return raw === null ? null : decodeBase64(raw);
  }

  deleteBlob(storageKey: string): void {
    this.callJson("deleteBlob", { storageKey });
  }

  exportBackup(
    exportOpts: EngineWasmBackupExportOptions,
  ): EngineWasmBackupExportResult {
    return decodeBackupExportResult(
      this.callJson("exportBackup", { ...exportOpts }),
      decodeBase64,
    );
  }

  inspectBackup(
    archiveBytes: Uint8Array,
    password?: string,
  ): EngineWasmBackupInspectResult {
    assertBoundedPayload(archiveBytes, "backup archive");
    return decodeBackupInspectResult(
      this.callJson("inspectBackup", {
        archiveBase64: encodeBase64(archiveBytes),
        ...(password !== undefined ? { password } : {}),
      }),
    );
  }

  restoreBackup(
    archiveBytes: Uint8Array,
    restoreOpts: EngineWasmBackupRestoreOptions = {},
  ): EngineWasmBackupRestoreResult {
    assertBoundedPayload(archiveBytes, "backup archive");
    return decodeBackupRestoreResult(
      this.callJson("restoreBackup", {
        ...restoreOpts,
        archiveBase64: encodeBase64(archiveBytes),
      }),
    );
  }

  dispose(): void {
    if (this.hostState.status === "ready") {
      try {
        this.callJson("clearSession", {});
      } catch {
        // Best-effort clear before wiping WASM linear memory.
      }
    }
    this.poisonAndDispose();
  }

  private poisonAndDispose(): void {
    this.lastHostLen = 0;
    this.takeWasiStderr();
    if (this.hostState.status === "ready") {
      try {
        new Uint8Array(this.hostState.exports.memory.buffer).fill(0);
      } catch {
        // Best-effort zeroize if linear memory is already detached.
      }
    }
    this.hostState = transitionEngineWasmHostState(this.hostState, {
      type: "DISPOSE",
    });
  }

  private getExports(): TearleadsEngineWasmExports {
    if (this.hostState.status !== "ready") {
      throw new Error(
        `EngineWasmHost is not ready (status: ${this.hostState.status})`,
      );
    }
    return this.hostState.exports;
  }

  private writeBufferToWasm(bytes: Uint8Array): number {
    this.lastHostLen = bytes.byteLength;
    try {
      return writeWasmMemoryBuffer(this.getExports(), bytes);
    } catch (error: unknown) {
      this.lastHostLen = 0;
      throw error;
    }
  }

  private fillRandomSlice(dstPtr: number, dstLen: number): boolean {
    try {
      if (dstLen > 0) {
        const exp = this.getExports();
        const view = new Uint8Array(
          exp.memory.buffer,
          dstPtr >>> 0,
          dstLen >>> 0,
        );
        this.fillRandom(view);
      }
      return true;
    } catch {
      return false;
    }
  }

  private handleHostJsonOp(
    reqPtr: number,
    reqLen: number,
    exec: (req: Uint8Array) => Uint8Array,
  ): number {
    const req = readWasmMemorySlice(this.getExports(), reqPtr, reqLen);
    let resp: Uint8Array | null = null;
    try {
      resp = exec(req);
      return this.writeBufferToWasm(resp);
    } finally {
      req.fill(0);
      resp?.fill(0);
    }
  }

  private buildImports(): WebAssembly.Imports {
    const wasi = createWasiImports({
      fillRandomSlice: (dstPtr, dstLen) => this.fillRandomSlice(dstPtr, dstLen),
      getMemory: () => this.getExports().memory,
      nowMs: this.nowMs,
    });
    this.takeWasiStderr = wasi.takeStderr;
    return {
      tearleads_host: {
        host_blob_op: (reqPtr: number, reqLen: number): number =>
          this.handleHostJsonOp(reqPtr, reqLen, (req) =>
            executeHostBlobJson(this.options.blobs, req),
          ),
        host_last_len: (): number => {
          const len = this.lastHostLen >>> 0;
          this.lastHostLen = 0;
          return len;
        },
        host_now_ms: (): number => this.nowMs(),
        host_random_bytes: (dstPtr: number, dstLen: number): number =>
          this.fillRandomSlice(dstPtr, dstLen) ? 0 : 1,
        host_sql_exec: (reqPtr: number, reqLen: number): number =>
          this.handleHostJsonOp(reqPtr, reqLen, (req) =>
            executeHostSqlJson(this.options.database, req),
          ),
      },
      wasi_snapshot_preview1: wasi.imports,
    };
  }

  private handleWasmTrap(
    exp: TearleadsEngineWasmExports,
    reqPtr: number,
    reqLen: number,
    called: boolean,
    trapError: unknown,
  ): never {
    const stderr = this.takeWasiStderr();
    if (!called && reqPtr !== 0 && this.hostState.status === "ready") {
      try {
        exp.tearleads_engine_free(reqPtr, reqLen);
      } catch {
        // Best-effort cleanup before poisoning the instance.
      }
    }
    this.poisonAndDispose();
    const base =
      trapError instanceof Error ? trapError.message : String(trapError);
    const msg = stderr.length > 0 ? `${base} (stderr: ${stderr})` : base;
    throw new EngineWasmTrappedError(msg, { cause: trapError });
  }

  private freeWasmOrPoison(
    exp: TearleadsEngineWasmExports,
    ptr: number,
    len: number,
  ): void {
    if (ptr === 0 || len === 0) {
      return;
    }
    try {
      exp.tearleads_engine_free(ptr, len);
    } catch (freeTrap: unknown) {
      this.poisonAndDispose();
      const base =
        freeTrap instanceof Error ? freeTrap.message : String(freeTrap);
      throw new EngineWasmTrappedError(base, { cause: freeTrap });
    }
  }

  callJson(
    method: string,
    params: Record<string, unknown>,
  ): Record<string, unknown> {
    const exp = this.getExports();
    const reqBytes = encodeUtf8(JSON.stringify({ method, params }));
    let respBytes: Uint8Array | null = null;
    try {
      if (reqBytes.byteLength > MAX_ENGINE_WASM_REQUEST_JSON_BYTES) {
        throw new Error(
          `[invalid_params] ${method} request (${reqBytes.byteLength} bytes) exceeds ${MAX_ENGINE_WASM_REQUEST_JSON_BYTES}-byte limit`,
        );
      }
      respBytes = invokeWasmCommandRaw(
        exp,
        reqBytes,
        (e, p, l, c, err) => this.handleWasmTrap(e, p, l, c, err),
        (e, p, l) => this.freeWasmOrPoison(e, p, l),
      );
      const parsed: unknown = JSON.parse(decodeUtf8(respBytes));
      return unwrapEnvelope(parsed);
    } finally {
      reqBytes.fill(0);
      respBytes?.fill(0);
    }
  }
}

/**
 * Instantiates `tearleads_engine_wasm.wasm` synchronously inside a browser
 * Dedicated Worker (or Bun test host) over a co-located SQLite database and
 * synchronous blob store.
 */
export function createEngineWasmHost(
  options: CreateEngineWasmHostOptions,
): EngineWasmHost {
  const core = new EngineWasmHostImpl(options);
  const sync = createEngineWasmSyncMethods((method, params) =>
    core.callJson(method, params),
  );
  return {
    deleteBlob: (storageKey) => core.deleteBlob(storageKey),
    dispose: () => core.dispose(),
    exportBackup: (exportOpts) => core.exportBackup(exportOpts),
    inspectBackup: (archiveBytes, password) =>
      core.inspectBackup(archiveBytes, password),
    listContainers: (organizationId) => core.listContainers(organizationId),
    listDocuments: (containerId) => core.listDocuments(containerId),
    migrateSchema: () => core.migrateSchema(),
    queryCalendar: (startDate, endDate) =>
      core.queryCalendar(startDate, endDate),
    readBlob: (storageKey) => core.readBlob(storageKey),
    readDocument: (localId) => core.readDocument(localId),
    restoreBackup: (archiveBytes, restoreOpts) =>
      core.restoreBackup(archiveBytes, restoreOpts),
    saveDocument: (params) => core.saveDocument(params),
    searchDocuments: (query, limit) => core.searchDocuments(query, limit),
    get state() {
      return core.state;
    },
    ...sync,
    upsertContainer: (params) => core.upsertContainer(params),
    version: () => core.version(),
    writeBlob: (storageKey, bytes) => core.writeBlob(storageKey, bytes),
  };
}
