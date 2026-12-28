import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import {
  type NativeEngineHost,
  type NativeEngineOpenOptions,
  type NativePersistentEngineOptions,
  openNativeMemoryEngine,
  openNativePersistentEngine,
} from "@tearleads/core/native";
import { errorMessage } from "./nativeBridgeHttp";
import {
  NativeEngineEventPump,
  type NativeEngineEventsPollResult,
} from "./nativeEngineEventHub";
import { deriveNativeSqliteKey } from "./nativeEngineKey";
import {
  parseDeleteDbName,
  parseEnableNativeSyncParams,
  parseOpenParams,
} from "./nativeEngineParams";

const ENGINE_NOT_INITIALIZED_MESSAGE = "Native engine has not been opened.";
const MAX_MEMORY_ENGINES = 16;

type NativeEngineHandle = Pick<
  NativeEngineHost,
  "callRawProto" | "close" | "enableNativeSync" | "pollEventsJson"
>;

export interface NativeEngineBackend {
  readonly openMemory: (
    options?: NativeEngineOpenOptions,
  ) => NativeEngineHandle;
  readonly openPersistent: (
    databaseFile: string,
    key: Uint8Array,
    blobDirectory: string,
    options: NativePersistentEngineOptions,
  ) => NativeEngineHandle;
}

export interface NativeEngineManagerOptions {
  readonly backend?: NativeEngineBackend | undefined;
  readonly engineDir: string;
  readonly onWipeSiblingStorage?: (() => Promise<void>) | undefined;
  /** Milliseconds an idle sync-enabled handle waits without poll/proto activity before closing (default 10 s). */
  readonly syncLeaseGraceMs?: number | undefined;
}

export interface NativeEngineRpcRequest {
  readonly connectionId: string;
  readonly method:
    | "close"
    | "delete"
    | "enableNativeSync"
    | "open"
    | "ping"
    | "wipeStorage";
  readonly params?: unknown;
}

export type NativeEngineRpcResponse =
  | { readonly epoch: number; readonly ok: true }
  | { readonly message: "pong"; readonly ok: true }
  | { readonly ok: true }
  | { readonly message: string; readonly ok: false };

export type NativeEngineProtoResponse =
  | { readonly ok: true; readonly responseBytes: Uint8Array }
  | { readonly message: string; readonly ok: false; readonly status: number };

interface PersistentEngineTarget {
  readonly blobDir: string;
  readonly dbFile: string;
}

interface ActiveEngineConnection {
  readonly engine: NativeEngineHandle;
  readonly events: NativeEngineEventPump;
  readonly target: PersistentEngineTarget | null;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/**
 * Manages full native Rust Tearleads engine handles (`libtearleads_native` ABI
 * v7) in the Electrobun Bun main process, co-locating encrypted SQLite,
 * encrypted HMAC-named disk blobs, Loro CRDTs, FTS5, ViewModel slices, and the
 * in-process `NativeSyncDriver`.
 */
export class NativeEngineManager {
  private readonly backend: NativeEngineBackend;
  private readonly connections = new Map<string, ActiveEngineConnection>();
  private readonly engineDir: string;
  private readonly lastPersistentTargetByConnection = new Map<
    string,
    PersistentEngineTarget
  >();
  private readonly onWipeSiblingStorage: (() => Promise<void>) | undefined;
  private readonly syncLeaseGraceMs: number | undefined;
  private operationQueue: Promise<void> = Promise.resolve();
  private pendingPersistentOpens = 0;

  constructor(options: NativeEngineManagerOptions) {
    this.engineDir = options.engineDir;
    this.onWipeSiblingStorage = options.onWipeSiblingStorage;
    this.syncLeaseGraceMs = options.syncLeaseGraceMs;
    this.backend = options.backend ?? {
      openMemory: (openOptions) => openNativeMemoryEngine(openOptions),
      openPersistent: (databaseFile, key, blobDirectory, openOptions) =>
        openNativePersistentEngine(
          databaseFile,
          key,
          blobDirectory,
          openOptions,
        ),
    };
  }

  private resolvePersistentTarget(dbName: string): PersistentEngineTarget {
    const dbHash = sha256Hex(dbName);
    return {
      blobDir: join(this.engineDir, `${dbHash}.blobs`),
      dbFile: join(this.engineDir, `${dbHash}.sqlite3`),
    };
  }

  private hasActivePersistentConnection(): boolean {
    for (const active of this.connections.values()) {
      if (active.target !== null) {
        return true;
      }
    }
    return false;
  }

  hasOpenPersistentConnection(): boolean {
    return (
      this.pendingPersistentOpens > 0 || this.hasActivePersistentConnection()
    );
  }

  closeAll(): void {
    for (const connectionId of [...this.connections.keys()]) {
      this.closeConnection(connectionId);
    }
    this.lastPersistentTargetByConnection.clear();
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.operationQueue.then(work);
    this.operationQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** Closes all native engine handles and deletes the `native-engine` directory. */
  wipeOwnStorage(): Promise<void> {
    return this.enqueue(async () => {
      this.closeAll();
      await rm(this.engineDir, { force: true, recursive: true });
    });
  }

  handleProtoCall(
    connectionId: string,
    requestBytes: Uint8Array,
  ): Promise<NativeEngineProtoResponse> {
    return this.enqueue(async () => {
      const active = this.connections.get(connectionId);
      if (!active) {
        return {
          message: ENGINE_NOT_INITIALIZED_MESSAGE,
          ok: false,
          status: 400,
        };
      }
      try {
        const responseBytes = active.engine.callRawProto(requestBytes);
        active.events.markActivity();
        return {
          ok: true,
          responseBytes,
        };
      } catch (error) {
        return {
          message: errorMessage(error),
          ok: false,
          status: 500,
        };
      }
    });
  }

  /**
   * Non-blocking long-poll waiting up to `timeoutMs` for push events emitted by
   * the connection's in-process Rust `NativeSyncDriver` epoch. Runs outside
   * `operationQueue` so parked event polls never block `callProto` or `close`.
   */
  waitForEvents(
    connectionId: string,
    expectedEpoch: number,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<NativeEngineEventsPollResult> {
    const active = this.connections.get(connectionId);
    if (!active) {
      return Promise.resolve({
        ok: true,
        payloadJson: JSON.stringify({
          closed: true,
          epoch: expectedEpoch,
          events: [],
        }),
      });
    }
    return active.events.waitForEvents(expectedEpoch, timeoutMs, signal);
  }

  handleRequest(
    request: NativeEngineRpcRequest,
  ): Promise<NativeEngineRpcResponse> {
    const isPersistentOpen =
      request.method === "open" &&
      typeof request.params === "object" &&
      request.params !== null &&
      Reflect.get(request.params, "persistence") !== "memory";
    if (isPersistentOpen) {
      this.pendingPersistentOpens += 1;
    }
    return this.enqueue(async () => {
      try {
        return await this.executeRequest(request);
      } finally {
        if (isPersistentOpen) {
          this.pendingPersistentOpens = Math.max(
            0,
            this.pendingPersistentOpens - 1,
          );
        }
      }
    });
  }

  private async executeRequest(
    request: NativeEngineRpcRequest,
  ): Promise<NativeEngineRpcResponse> {
    try {
      switch (request.method) {
        case "ping":
          return { message: "pong", ok: true };
        case "open":
          return this.handleOpen(request.connectionId, request.params);
        case "enableNativeSync":
          return this.handleEnableNativeSync(
            request.connectionId,
            request.params,
          );
        case "close":
          this.closeConnection(request.connectionId);
          return { ok: true };
        case "delete":
          return await this.handleDelete(request.connectionId, request.params);
        case "wipeStorage":
          return await this.handleWipeStorage();
        default:
          return {
            message: `Unsupported native engine method: ${String(request.method)}`,
            ok: false,
          };
      }
    } catch (error) {
      return {
        message: errorMessage(error),
        ok: false,
      };
    }
  }

  private handleEnableNativeSync(
    connectionId: string,
    rawParams: unknown,
  ): NativeEngineRpcResponse {
    const active = this.connections.get(connectionId);
    if (!active) {
      return {
        message: ENGINE_NOT_INITIALIZED_MESSAGE,
        ok: false,
      };
    }
    const config = parseEnableNativeSyncParams(rawParams);
    const result = active.engine.enableNativeSync(config);
    active.events.setEpoch(result.epoch);
    return result;
  }

  private closeConnection(connectionId: string): ActiveEngineConnection | null {
    const active = this.connections.get(connectionId);
    if (!active) {
      return null;
    }
    this.connections.delete(connectionId);
    active.events.close();
    active.engine.close();
    return active;
  }

  private closeConnectionsForFile(dbFile: string): void {
    for (const [connectionId, active] of [...this.connections.entries()]) {
      if (active.target?.dbFile === dbFile) {
        this.closeConnection(connectionId);
      }
    }
  }

  private ensureMemoryCapacity(excludingConnectionId: string): void {
    let memoryCount = 0;
    for (const [id, active] of this.connections.entries()) {
      if (id !== excludingConnectionId && active.target === null) {
        memoryCount += 1;
      }
    }
    if (memoryCount >= MAX_MEMORY_ENGINES) {
      throw new Error("Too many open in-memory native engine handles.");
    }
  }

  private registerConnection(
    connectionId: string,
    engine: NativeEngineHandle,
    target: PersistentEngineTarget | null,
  ): void {
    let active!: ActiveEngineConnection;
    const scheduleClose = (shouldClose: () => boolean) => {
      void this.enqueue(async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        if (this.connections.get(connectionId) === active && shouldClose()) {
          this.closeConnection(connectionId);
        }
      });
    };
    const events = new NativeEngineEventPump(
      (epoch, timeoutMs) => engine.pollEventsJson(epoch, timeoutMs),
      {
        leaseGraceMs: this.syncLeaseGraceMs,
        onEpochClosed: () => scheduleClose(() => true),
        onLeaseExpired: (generation) =>
          scheduleClose(() => active.events.isLeaseExpired(generation)),
      },
    );
    active = { engine, events, target };
    this.connections.set(connectionId, active);
  }

  private handleOpen(
    connectionId: string,
    rawParams: unknown,
  ): NativeEngineRpcResponse {
    const params = parseOpenParams(rawParams);

    if (params.persistence === "memory") {
      this.ensureMemoryCapacity(connectionId);
      this.closeConnection(connectionId);
      this.lastPersistentTargetByConnection.delete(connectionId);
      const engine = this.backend.openMemory(
        params.runtimePeerSeed !== undefined
          ? { runtimePeerSeed: params.runtimePeerSeed }
          : {},
      );
      this.registerConnection(connectionId, engine, null);
      return { ok: true };
    }

    if (params.cipher !== "chacha20") {
      return {
        message: `Unsupported native engine cipher: ${params.cipher}`,
        ok: false,
      };
    }
    if (params.key.length === 0) {
      return {
        message: "Persistent native engine requires a non-empty cipher key.",
        ok: false,
      };
    }
    if (!params.blobKeyBase64 || params.blobKeyBase64.length === 0) {
      return {
        message: "Persistent native engine requires a 32-byte blobKeyBase64.",
        ok: false,
      };
    }

    const keyBytes = deriveNativeSqliteKey(params.key);
    let blobKeyBytes: Uint8Array;
    try {
      blobKeyBytes = deriveNativeSqliteKey(params.blobKeyBase64);
    } catch (error) {
      keyBytes.fill(0);
      throw error;
    }
    try {
      const target = this.resolvePersistentTarget(params.dbName);
      const { blobDir, dbFile } = target;
      // NativeBlobBackend::open_disk requires blobDirectory to exist as a real
      // private non-symlink directory before opening.
      mkdirSync(this.engineDir, { mode: 0o700, recursive: true });
      mkdirSync(blobDir, { mode: 0o700, recursive: true });

      this.closeConnection(connectionId);
      this.lastPersistentTargetByConnection.delete(connectionId);
      // libtearleads_native enforces single-open-per-path within the process;
      // release any stale handle for the same dbFile before reopening on reload.
      this.closeConnectionsForFile(dbFile);

      const namespace =
        params.blobNamespace && params.blobNamespace.trim().length > 0
          ? params.blobNamespace
          : params.dbName;
      const engine = this.backend.openPersistent(dbFile, keyBytes, blobDir, {
        blobEncryption: { key: blobKeyBytes, namespace },
        ...(params.runtimePeerSeed !== undefined
          ? { runtimePeerSeed: params.runtimePeerSeed }
          : {}),
      });
      this.registerConnection(connectionId, engine, target);
      this.lastPersistentTargetByConnection.set(connectionId, target);
      return { ok: true };
    } finally {
      keyBytes.fill(0);
      blobKeyBytes.fill(0);
    }
  }

  private async handleDelete(
    connectionId: string,
    rawParams?: unknown,
  ): Promise<NativeEngineRpcResponse> {
    const explicitDbName = parseDeleteDbName(rawParams);
    let target: PersistentEngineTarget | null;
    if (explicitDbName !== undefined) {
      target = this.resolvePersistentTarget(explicitDbName);
      for (const active of this.connections.values()) {
        if (active.target?.dbFile === target.dbFile) {
          return {
            message: `Cannot delete native Rust engine database "${explicitDbName}" while it is currently open.`,
            ok: false,
          };
        }
      }
    } else {
      const closed = this.closeConnection(connectionId);
      target =
        closed?.target ??
        this.lastPersistentTargetByConnection.get(connectionId) ??
        null;
      this.lastPersistentTargetByConnection.delete(connectionId);
    }
    if (target) {
      this.closeConnectionsForFile(target.dbFile);
      for (const [id, remembered] of [
        ...this.lastPersistentTargetByConnection.entries(),
      ]) {
        if (remembered.dbFile === target.dbFile) {
          this.lastPersistentTargetByConnection.delete(id);
        }
      }
      await Promise.all([
        rm(target.dbFile, { force: true }),
        rm(`${target.dbFile}-journal`, { force: true }),
        rm(`${target.dbFile}-wal`, { force: true }),
        rm(`${target.dbFile}-shm`, { force: true }),
        rm(target.blobDir, { force: true, recursive: true }),
      ]);
    }
    return { ok: true };
  }

  private async handleWipeStorage(): Promise<NativeEngineRpcResponse> {
    if (this.hasActivePersistentConnection()) {
      return {
        message:
          "Cannot wipe storage while any connection holds an open persistent database or engine.",
        ok: false,
      };
    }
    this.closeAll();
    await rm(this.engineDir, { force: true, recursive: true });
    await this.onWipeSiblingStorage?.();
    return { ok: true };
  }
}
