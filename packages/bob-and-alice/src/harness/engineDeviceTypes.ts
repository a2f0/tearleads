import type {
  DirectEngineHost,
  EngineClient,
  SecurityIncident,
  Tearleads,
} from "@tearleads/client-sdk";
import type { DeviceTransport } from "./transport";

/** Optional test timing overrides shared by `World` and `Device`. */
export interface WorldOptions {
  /**
   * Whether users agree when a device asks them about a folder that moved before
   * their change was sent. Otherwise such a change counts as one that never
   * reached the API.
   */
  readonly agreesToMoves?: boolean | undefined;
  /** Shorten background key-rotation waits in scenarios that test key looks. */
  readonly fastKeyRotation?: boolean | undefined;
  /** Shorten native sync lane and refused-move retry backoff (`100..1000 ms`). */
  readonly fastLaneBackoff?: boolean | undefined;
  /**
   * Back native devices with ChaCha20-encrypted SQLite files on disk so a
   * device can `restart`/`reload` or be inspected through raw `DeviceSql`.
   * Defaults to `false` (in-memory native SQLite).
   */
  readonly persistent?: boolean | undefined;
}

/** One `logError` report from the SDK or Rust engine. */
export interface LoggedError {
  readonly message: string | Error;
  readonly cause: unknown;
}

export interface ForgedSpanEntry {
  readonly appKind: "container-metadata" | "documents";
  readonly end: string;
  readonly localId: string;
  readonly start: string;
  readonly updateData: string;
  readonly updateId: string;
}

export interface CachedContainerKek {
  readonly containerId: string;
  readonly containerKeyEpochId: string;
  readonly wraps: ReadonlyArray<Record<string, unknown>>;
}

export interface CachedContentKeyBundle {
  readonly contentKeyEpoch: number;
  readonly documentId: string;
  readonly targets: ReadonlyArray<Record<string, unknown>>;
}

export interface ForgeryInterceptorState {
  readonly containerKeksByEpochId: Map<string, CachedContainerKek>;
  readonly contentKeyBundlesByDocId: Map<string, CachedContentKeyBundle>;
  readonly forgedByUpdateId: Map<string, ForgedSpanEntry>;
  readonly groupMemberEnvelopes: Array<Record<string, unknown>>;
}

export type DeviceSqlBinding = string | number | null;

/**
 * Thrown once an install's storage is closed, and by `DeviceSql` on native
 * while no engine holds its database: a restart's gap.
 */
export class DeviceStorageClosedError extends Error {
  override readonly name = "DeviceStorageClosedError";
}

/**
 * Raw SQL over one install's own database, past the engine's surface. Only
 * the harness's reads of what a device stored, its forged or relayed rows in
 * the device's own outgoing queue, and a folder role that an older version
 * stored, go through it.
 */
export interface DeviceSql {
  all(
    sql: string,
    bind?: ReadonlyArray<DeviceSqlBinding>,
  ): Record<string, unknown>[];
  run(sql: string, bind?: ReadonlyArray<DeviceSqlBinding>): void;
}

export interface DeviceStorageIdentity {
  readonly blobKey: Uint8Array;
  readonly databaseId: string;
  readonly runtimePeerSeed: string;
}

/** What one install keeps between restarts, and the engine host over it. */
export interface DeviceBacking {
  readonly engineHost: "native" | "wasm";
  /**
   * Whether the backing survives `restart`/`reload` and supports direct
   * `DeviceSql` inspection (`true` for persistent native files and WASM;
   * `false` for in-memory native SQLite).
   */
  readonly persistent: boolean;
  readonly sql: DeviceSql;
  /**
   * Reads security incidents directly from the live engine host when backed by
   * an in-memory native database without raw SQL attachment access.
   */
  readonly listSecurityIncidents?: (() => SecurityIncident[]) | undefined;
  /** Opens an engine host over this install's database and blobs. */
  openEngineHost(): Promise<DirectEngineHost>;
  /** Closes the raw SQL handle; no engine host opens over it again. */
  close(): void;
  /**
   * Closes the storage and removes what the install kept. Call it once the
   * engine host has closed: until then the host still has the files open.
   */
  destroy(): void;
}

export interface EngineDeviceStorage
  extends DeviceStorageIdentity,
    DeviceBacking {
  readonly errors: LoggedError[];
  readonly forgery: ForgeryInterceptorState;
  readonly incidents: unknown[];
  readonly transport: DeviceTransport;
}

export interface EngineAuthFacadeDeps {
  readonly engine: EngineClient;
  readonly origin: string;
  readonly shell: Tearleads;
  readonly storage: EngineDeviceStorage;
}
