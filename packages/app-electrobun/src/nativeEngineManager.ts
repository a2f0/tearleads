import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { rm, unlink } from "node:fs/promises";
import { join } from "node:path";
import {
  type NativeEngineHost,
  type NativeEngineOpenOptions,
  type NativePersistentEngineOptions,
  openNativeMemoryEngine,
  openNativePersistentEngine,
} from "@tearleads/core/native";
import { deriveNativeSqliteKey } from "./nativeSqliteManager";

const ENGINE_NOT_INITIALIZED_MESSAGE = "Native engine has not been opened.";
const MAX_MEMORY_ENGINES = 16;

export interface NativeEngineBackend {
  readonly openMemory: (
    options?: NativeEngineOpenOptions,
  ) => Pick<NativeEngineHost, "callRawJson" | "close">;
  readonly openPersistent: (
    databaseFile: string,
    key: Uint8Array,
    blobDirectory: string,
    options: NativePersistentEngineOptions,
  ) => Pick<NativeEngineHost, "callRawJson" | "close">;
}

export interface NativeEngineManagerOptions {
  readonly backend?: NativeEngineBackend | undefined;
  readonly engineDir: string;
  readonly hasSiblingOpenPersistent?: (() => boolean) | undefined;
  readonly onWipeSiblingStorage?: (() => Promise<void>) | undefined;
}

export interface NativeEngineRpcRequest {
  readonly connectionId: string;
  readonly method:
    | "call"
    | "close"
    | "delete"
    | "open"
    | "ping"
    | "wipeStorage";
  readonly params?: unknown;
}

export type NativeEngineRpcResponse =
  | { readonly message: "pong"; readonly ok: true }
  | { readonly ok: true }
  | { readonly ok: true; readonly responseJson: string }
  | { readonly message: string; readonly ok: false };

interface PersistentEngineTarget {
  readonly blobDir: string;
  readonly dbFile: string;
}

interface ActiveEngineConnection {
  readonly engine: Pick<NativeEngineHost, "callRawJson" | "close">;
  readonly target: PersistentEngineTarget | null;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) {
    return error.message;
  }
  return String(error);
}

function readOptionalStringParam(
  obj: object,
  field: string,
): string | undefined {
  const value = Reflect.get(obj, field);
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new Error(`Engine open ${field} must be a string.`);
  }
  return value;
}

function parsePersistenceMode(value: unknown): "memory" | "opfs-sahpool" {
  if (value === undefined) {
    return "memory";
  }
  if (value === "memory" || value === "opfs-sahpool") {
    return value;
  }
  throw new Error("Engine open received an invalid persistence mode.");
}

function parseOpenParams(value: unknown): {
  readonly blobKeyBase64: string | undefined;
  readonly blobNamespace: string | undefined;
  readonly cipher: string;
  readonly dbName: string;
  readonly key: string;
  readonly persistence: "memory" | "opfs-sahpool";
  readonly runtimePeerSeed: string | undefined;
} {
  if (typeof value !== "object" || value === null) {
    throw new Error("Engine open params must be an object.");
  }
  const dbName = Reflect.get(value, "dbName");
  const cipher = Reflect.get(value, "cipher");
  const key = Reflect.get(value, "key");
  if (typeof dbName !== "string" || dbName.trim().length === 0) {
    throw new Error("Engine open requires a non-empty dbName.");
  }
  if (typeof cipher !== "string" || cipher.length === 0) {
    throw new Error("Engine open requires a cipher.");
  }
  if (typeof key !== "string") {
    throw new Error("Engine open requires a string key.");
  }
  return {
    blobKeyBase64: readOptionalStringParam(value, "blobKeyBase64"),
    blobNamespace: readOptionalStringParam(value, "blobNamespace"),
    cipher,
    dbName,
    key,
    persistence: parsePersistenceMode(Reflect.get(value, "persistence")),
    runtimePeerSeed: readOptionalStringParam(value, "runtimePeerSeed"),
  };
}

function parseCallParams(value: unknown): { readonly requestJson: string } {
  if (typeof value !== "object" || value === null) {
    throw new Error("Engine call params must be an object.");
  }
  const requestJson = Reflect.get(value, "requestJson");
  if (typeof requestJson !== "string" || requestJson.length === 0) {
    throw new Error("Engine call requires a non-empty requestJson string.");
  }
  return { requestJson };
}

function parseDeleteDbName(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null) {
    throw new Error("Engine delete params must be an object.");
  }
  const dbName = Reflect.get(value, "dbName");
  if (dbName === undefined) return undefined;
  if (typeof dbName !== "string" || dbName.trim().length === 0) {
    throw new Error("Engine delete dbName must be a non-empty string.");
  }
  return dbName;
}

async function unlinkIfPresent(filePath: string): Promise<void> {
  try {
    await unlink(filePath);
  } catch (error) {
    const code =
      typeof error === "object" && error !== null
        ? Reflect.get(error, "code")
        : undefined;
    if (code !== "ENOENT") {
      throw error;
    }
  }
}

/**
 * Manages full native Rust Tearleads engine handles (`libtearleads_native` ABI
 * v4) in the Electrobun Bun main process, co-locating encrypted SQLite,
 * encrypted HMAC-named disk blobs, Loro CRDTs, FTS5, and ViewModel slices.
 */
export class NativeEngineManager {
  private readonly backend: NativeEngineBackend;
  private readonly connections = new Map<string, ActiveEngineConnection>();
  private readonly engineDir: string;
  private readonly hasSiblingOpenPersistent: (() => boolean) | undefined;
  private readonly lastPersistentTargetByConnection = new Map<
    string,
    PersistentEngineTarget
  >();
  private readonly onWipeSiblingStorage: (() => Promise<void>) | undefined;
  private operationQueue: Promise<void> = Promise.resolve();
  private pendingPersistentOpens = 0;

  constructor(options: NativeEngineManagerOptions) {
    this.engineDir = options.engineDir;
    this.hasSiblingOpenPersistent = options.hasSiblingOpenPersistent;
    this.onWipeSiblingStorage = options.onWipeSiblingStorage;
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
        case "call":
          return this.handleCall(request.connectionId, request.params);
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

  private closeConnection(connectionId: string): ActiveEngineConnection | null {
    const active = this.connections.get(connectionId);
    if (!active) {
      return null;
    }
    this.connections.delete(connectionId);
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
      this.connections.set(connectionId, { engine, target: null });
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
      this.connections.set(connectionId, { engine, target });
      this.lastPersistentTargetByConnection.set(connectionId, target);
      return { ok: true };
    } finally {
      keyBytes.fill(0);
      blobKeyBytes.fill(0);
    }
  }

  private handleCall(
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
    const params = parseCallParams(rawParams);
    const responseJson = active.engine.callRawJson(params.requestJson);
    return { ok: true, responseJson };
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
        unlinkIfPresent(target.dbFile),
        unlinkIfPresent(`${target.dbFile}-journal`),
        unlinkIfPresent(`${target.dbFile}-wal`),
        unlinkIfPresent(`${target.dbFile}-shm`),
        rm(target.blobDir, { force: true, recursive: true }),
      ]);
    }
    return { ok: true };
  }

  private async handleWipeStorage(): Promise<NativeEngineRpcResponse> {
    if (
      this.hasActivePersistentConnection() ||
      this.hasSiblingOpenPersistent?.()
    ) {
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
