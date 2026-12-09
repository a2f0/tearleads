import {
  decodeBase64,
  decodeUtf8,
  encodeBase64,
  encodeUtf8,
  executeHostBlobJson,
  executeHostSqlJson,
} from "./engineWasmCodec";
import {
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
  type EngineWasmHostState,
  INITIAL_ENGINE_WASM_HOST_STATE,
  type TearleadsEngineWasmExports,
  transitionEngineWasmHostState,
} from "./engineWasmState";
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
  INITIAL_ENGINE_WASM_HOST_STATE,
  transitionEngineWasmHostState,
} from "./engineWasmState";
export type {
  CreateEngineWasmHostOptions,
  EngineWasmAttachmentInput,
  EngineWasmBackupExportCommonOptions,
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

const MAX_ENGINE_WASM_PAYLOAD_BYTES = 256 * 1024 * 1024;
// Sized to fit a max 256 MiB base64 archive (~342 MiB) plus envelope metadata
// while still bounding arbitrary JSON command payloads such as saveDocument.
const MAX_ENGINE_WASM_REQUEST_JSON_BYTES = 360 * 1024 * 1024;

function assertBoundedPayload(bytes: Uint8Array, label: string): void {
  if (bytes.byteLength > MAX_ENGINE_WASM_PAYLOAD_BYTES) {
    throw new Error(
      `[invalid_params] ${label} (${bytes.byteLength} bytes) exceeds ${MAX_ENGINE_WASM_PAYLOAD_BYTES}-byte limit`,
    );
  }
}

class EngineWasmHostImpl implements EngineWasmHost {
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

    const instance = new WebAssembly.Instance(compiled, this.buildImports());
    this.hostState = transitionEngineWasmHostState(this.hostState, {
      exports: bindEngineExports(instance),
      type: "INITIALIZED",
    });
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

  exportBackup(
    exportOpts: EngineWasmBackupExportOptions,
  ): EngineWasmBackupExportResult {
    const raw = this.callJson("exportBackup", { ...exportOpts });
    return {
      blobBytes: reqNumber(raw, "blobBytes", "exportBackup"),
      blobCount: reqNumber(raw, "blobCount", "exportBackup"),
      bytes: decodeBase64(reqString(raw, "archiveBase64", "exportBackup")),
      fileName: reqString(raw, "fileName", "exportBackup"),
      rowCount: reqNumber(raw, "rowCount", "exportBackup"),
      tableCount: reqNumber(raw, "tableCount", "exportBackup"),
    };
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
        archiveBase64: encodeBase64(archiveBytes),
        ...restoreOpts,
      }),
    );
  }

  dispose(): void {
    this.lastHostLen = 0;
    this.takeWasiStderr();
    if (this.hostState.status === "ready") {
      try {
        // Best-effort wipe of WASM linear memory; JS string copies from prior
        // JSON calls remain subject to JS engine GC.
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
    const exp = this.getExports();
    this.lastHostLen = bytes.byteLength;
    if (bytes.byteLength === 0) {
      return 0;
    }
    const ptr = exp.tearleads_engine_alloc(bytes.byteLength) >>> 0;
    if (ptr === 0) {
      this.lastHostLen = 0;
      throw new Error(
        `tearleads-engine-wasm failed to allocate ${bytes.byteLength} host bytes`,
      );
    }
    new Uint8Array(exp.memory.buffer, ptr, bytes.byteLength).set(bytes);
    return ptr;
  }

  private readWasmSlice(ptr: number, len: number): Uint8Array {
    if (ptr === 0 || len === 0) {
      return new Uint8Array(0);
    }
    const exp = this.getExports();
    return new Uint8Array(exp.memory.buffer, ptr >>> 0, len >>> 0).slice();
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
    const req = this.readWasmSlice(reqPtr, reqLen);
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
    this.dispose();
    if (stderr.length > 0) {
      const base =
        trapError instanceof Error ? trapError.message : String(trapError);
      throw new Error(`${base} (stderr: ${stderr})`);
    }
    throw trapError;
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
      this.dispose();
      throw freeTrap;
    }
  }

  private invokeWasmRaw(
    exp: TearleadsEngineWasmExports,
    reqBytes: Uint8Array,
  ): Uint8Array {
    const reqLen = reqBytes.byteLength;
    let reqPtr = 0;
    try {
      reqPtr = exp.tearleads_engine_alloc(reqLen) >>> 0;
    } catch (trapError: unknown) {
      this.handleWasmTrap(exp, 0, reqLen, false, trapError);
    }
    if (reqPtr === 0) {
      throw new Error(
        `tearleads-engine-wasm failed to allocate ${reqLen} request bytes`,
      );
    }
    try {
      new Uint8Array(exp.memory.buffer, reqPtr, reqLen).set(reqBytes);
    } catch (copyError: unknown) {
      this.freeWasmOrPoison(exp, reqPtr, reqLen);
      throw copyError;
    }
    let respPtr: number;
    let respLen: number;
    try {
      respPtr = exp.tearleads_engine_call(reqPtr, reqLen) >>> 0;
      respLen = exp.tearleads_engine_result_len() >>> 0;
    } catch (trapError: unknown) {
      this.handleWasmTrap(exp, reqPtr, reqLen, true, trapError);
    }
    let respBytes: Uint8Array;
    try {
      respBytes =
        respPtr === 0 || respLen === 0
          ? new Uint8Array(0)
          : new Uint8Array(exp.memory.buffer, respPtr, respLen).slice();
    } catch (readError: unknown) {
      this.freeWasmOrPoison(exp, respPtr, respLen);
      throw readError;
    }
    this.freeWasmOrPoison(exp, respPtr, respLen);
    return respBytes;
  }

  private callJson(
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
      respBytes = this.invokeWasmRaw(exp, reqBytes);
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
  return new EngineWasmHostImpl(options);
}
