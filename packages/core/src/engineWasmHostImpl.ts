import {
  decodeUtf8,
  encodeUtf8,
  executeHostBlobJson,
  executeHostSqlJson,
} from "./engineWasmCodec";
import { unwrapEnvelope } from "./engineWasmDecoders";
import {
  assertAllowedImports,
  bindEngineExports,
  createWasiImports,
  defaultFillRandom,
} from "./engineWasmImports";
import {
  type EngineWasmHostState,
  EngineWasmTrappedError,
  INITIAL_ENGINE_WASM_HOST_STATE,
  invokeWasmCommandRaw,
  MAX_ENGINE_WASM_REQUEST_BYTES,
  readWasmMemorySlice,
  resolveBlobEncryptionConfig,
  type TearleadsEngineWasmExports,
  transitionEngineWasmHostState,
  writeWasmMemoryBuffer,
} from "./engineWasmState";
import type { CreateEngineWasmHostOptions } from "./engineWasmTypes";
import { ErrorCode } from "./generated/tearleads/core/v1/rpc_pb";
import { createEngineSystemServiceClient } from "./generated/tearleads/engine/v1/system_client";
import { TearleadsCoreError } from "./rpc";
import type { CoreWasmTransport } from "./transport";

export class EngineWasmHostImpl {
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
      createEngineSystemServiceClient(this.protoTransport()).installBlobKey({
        allowLocalSeeding: options.allowLocalSeeding === true,
        blobKey: blobEnc.key,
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

  get peerSeed(): string {
    return this.runtimePeerSeed;
  }

  dispose(): void {
    if (this.hostState.status === "ready") {
      try {
        createEngineSystemServiceClient(this.protoTransport()).clearSession({});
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

  coreVersion(): string {
    const exp = this.getExports();
    const ptr = exp.tearleads_engine_version_ptr() >>> 0;
    const len = exp.tearleads_engine_version_len() >>> 0;
    return decodeUtf8(readWasmMemorySlice(exp, ptr, len));
  }

  callRawProto(requestBytes: Uint8Array): Uint8Array {
    const exp = this.getExports();
    if (requestBytes.byteLength > MAX_ENGINE_WASM_REQUEST_BYTES) {
      throw new TearleadsCoreError(
        ErrorCode.INVALID_ARGUMENT,
        `proto request (${requestBytes.byteLength} bytes) exceeds ${MAX_ENGINE_WASM_REQUEST_BYTES}-byte limit`,
      );
    }
    return invokeWasmCommandRaw(
      exp,
      exp.tearleads_engine_proto_call,
      requestBytes,
      (e, p, l, c, err) => this.handleWasmTrap(e, p, l, c, err),
      (e, p, l) => this.freeWasmOrPoison(e, p, l),
    );
  }

  protoTransport(): CoreWasmTransport {
    return {
      coreVersion: () => this.coreVersion(),
      dispatch: (requestBytes) => this.callRawProto(requestBytes),
    };
  }

  callJson(
    method: string,
    params: Record<string, unknown>,
  ): Record<string, unknown> {
    const exp = this.getExports();
    const reqBytes = encodeUtf8(JSON.stringify({ method, params }));
    let respBytes: Uint8Array | null = null;
    try {
      if (reqBytes.byteLength > MAX_ENGINE_WASM_REQUEST_BYTES) {
        throw new Error(
          `[invalid_params] ${method} request (${reqBytes.byteLength} bytes) exceeds ${MAX_ENGINE_WASM_REQUEST_BYTES}-byte limit`,
        );
      }
      respBytes = invokeWasmCommandRaw(
        exp,
        exp.tearleads_engine_call,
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
