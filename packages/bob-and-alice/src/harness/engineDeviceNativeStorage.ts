import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  type NativeEngineHost,
  type NativeSqliteDatabase,
  NativeSqliteError,
  openNativeMemoryDatabase,
  openNativeMemoryEngine,
  openNativePersistentEngine,
} from "@tearleads/core/native";
import { normalizeSecurityIncident } from "./engineDeviceDb";
import {
  type DeviceBacking,
  type DeviceSql,
  type DeviceSqlBinding,
  DeviceStorageClosedError,
  type DeviceStorageIdentity,
} from "./engineDeviceTypes";

/** A vault directory is named for the process that owns it. */
const VAULT_DIRECTORY = /^tearleads-bob-and-alice-(\d+)-/u;
let sweptStaleVaults = false;

function isProcessGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error instanceof Error && Reflect.get(error, "code") === "ESRCH";
  }
}

/**
 * Disposing a device removes its vault once its engine has closed. Bun's
 * test runner ends a process without running its exit handlers, so a device
 * no scenario disposed, or whose engine was still closing, leaves its vault
 * behind. The next process to open a device removes the vaults of processes
 * that are gone; a live process's vaults are never touched.
 */
function sweepStaleVaults(root: string): void {
  if (sweptStaleVaults) return;
  sweptStaleVaults = true;
  for (const name of readdirSync(root)) {
    const pid = Number(VAULT_DIRECTORY.exec(name)?.[1]);
    if (!Number.isSafeInteger(pid) || pid === process.pid) continue;
    if (!isProcessGone(pid)) continue;
    try {
      rmSync(join(root, name), { force: true, recursive: true });
    } catch {
      // Another process's sweep is removing the same vault.
    }
  }
}

function toRecords(rows: ReadonlyArray<unknown>): Record<string, unknown>[] {
  const records: Record<string, unknown>[] = [];
  for (const row of rows) {
    if (typeof row !== "object" || row === null || Array.isArray(row)) continue;
    const record: Record<string, unknown> = {};
    for (const [column, value] of Object.entries(row)) {
      record[column] = value;
    }
    records.push(record);
  }
  return records;
}

const TEST_LANE_BACKOFF_METHOD = new TextEncoder().encode(
  "tearleads.engine.v1.EngineTestControl/SetLaneBackoff",
);
const TEST_SHARED_KEY_ROTATION_TIMING_METHOD = new TextEncoder().encode(
  "tearleads.engine.v1.EngineTestControl/SetSharedKeyRotationTiming",
);
const TEST_LANE_BACKOFF_BASE_MS = 100n;
const TEST_LANE_BACKOFF_MAX_MS = 1_000n;

// Shorten idle shared-org key-rotation timers in opt-in key-rotation scenarios
// while keeping `repeatMs` long (10 min) so periodic polling cannot mask
// event-driven triggers.
export const TEST_SHARED_KEY_ROTATION_TIMING = {
  afterConnectMs: 50,
  maxQuietWaitMs: 500,
  maxRetryMs: 2_000,
  minIntervalMs: 250,
  repeatMs: 10 * 60_000,
} as const;

function callEngineTestControl(
  host: NativeEngineHost,
  methodBytes: Uint8Array,
  methodLabel: string,
  payload: Uint8Array,
): void {
  // Encode tearleads.core.v1.RpcRequest { method = 1, payload = 2 }.
  const req = new Uint8Array(
    2 + methodBytes.byteLength + 2 + payload.byteLength,
  );
  let pos = 0;
  req[pos++] = 0x0a;
  req[pos++] = methodBytes.byteLength;
  req.set(methodBytes, pos);
  pos += methodBytes.byteLength;
  req[pos++] = 0x12;
  req[pos++] = payload.byteLength;
  req.set(payload, pos);
  const resp = host.callRawProto(req);
  if (resp[0] !== 0x0a) {
    const detail = new TextDecoder()
      .decode(resp)
      .replace(/[^\x20-\x7e]+/gu, " ");
    throw new Error(
      `EngineTestControl/${methodLabel} failed${detail.trim() ? `: ${detail.trim()}` : ""}`,
    );
  }
}

function applyTestLaneBackoff(
  host: NativeEngineHost,
  baseMs: bigint,
  maxMs: bigint,
): void {
  const payload = new Uint8Array(16);
  const view = new DataView(payload.buffer);
  view.setBigUint64(0, baseMs, true);
  view.setBigUint64(8, maxMs, true);
  callEngineTestControl(
    host,
    TEST_LANE_BACKOFF_METHOD,
    "SetLaneBackoff",
    payload,
  );
}

function applyTestSharedKeyRotationTiming(host: NativeEngineHost): void {
  const payload = new Uint8Array(40);
  const view = new DataView(payload.buffer);
  view.setBigUint64(
    0,
    BigInt(TEST_SHARED_KEY_ROTATION_TIMING.afterConnectMs),
    true,
  );
  view.setBigUint64(
    8,
    BigInt(TEST_SHARED_KEY_ROTATION_TIMING.minIntervalMs),
    true,
  );
  view.setBigUint64(
    16,
    BigInt(TEST_SHARED_KEY_ROTATION_TIMING.maxRetryMs),
    true,
  );
  view.setBigUint64(
    24,
    BigInt(TEST_SHARED_KEY_ROTATION_TIMING.maxQuietWaitMs),
    true,
  );
  view.setBigUint64(32, BigInt(TEST_SHARED_KEY_ROTATION_TIMING.repeatMs), true);
  callEngineTestControl(
    host,
    TEST_SHARED_KEY_ROTATION_TIMING_METHOD,
    "SetSharedKeyRotationTiming",
    payload,
  );
}

interface NativeTimingOptions {
  readonly fastKeyRotation?: boolean | undefined;
  readonly fastLaneBackoff?: boolean | undefined;
}

function buildNativeEngineOptions(
  identity: DeviceStorageIdentity,
  timing: NativeTimingOptions,
) {
  return {
    allowLocalSeeding:
      timing.fastLaneBackoff === true || timing.fastKeyRotation === true,
    blobEncryption: {
      key: identity.blobKey,
      namespace: identity.databaseId,
    },
    runtimePeerSeed: identity.runtimePeerSeed,
  };
}

function configureOptionalTestTiming(
  host: NativeEngineHost,
  timing: NativeTimingOptions,
): NativeEngineHost {
  if (!timing.fastLaneBackoff && !timing.fastKeyRotation) return host;
  try {
    if (timing.fastLaneBackoff) {
      applyTestLaneBackoff(
        host,
        TEST_LANE_BACKOFF_BASE_MS,
        TEST_LANE_BACKOFF_MAX_MS,
      );
    }
    if (timing.fastKeyRotation) {
      applyTestSharedKeyRotationTiming(host);
    }
  } catch (error) {
    host.close();
    throw error;
  }
  return host;
}

function openNativeVaultEngine(
  databaseFile: string,
  databaseKey: Uint8Array,
  blobDirectory: string,
  identity: DeviceStorageIdentity,
  timing: NativeTimingOptions,
): NativeEngineHost {
  return configureOptionalTestTiming(
    openNativePersistentEngine(
      databaseFile,
      databaseKey,
      blobDirectory,
      buildNativeEngineOptions(identity, timing),
    ),
    timing,
  );
}

/**
 * One install on `tearleads-native`: a ChaCha20-encrypted SQLite file and a
 * blob directory in a temporary directory of its own, which a restart
 * reopens and `destroy` removes once the engine has closed.
 *
 * The engine owns the only connection the native library will open on that
 * file, so the harness reaches its rows through a second native connection
 * that attaches the same file under the same key. Both connections run in
 * the one SQLite library, which arbitrates their file locks as it does for
 * any two connections, and the attached file stays under the write guard the
 * engine registered: once the engine has closed, the attachment reads and
 * writes nothing.
 */
export function createNativeDeviceBacking(
  identity: DeviceStorageIdentity,
  options?: NativeTimingOptions,
): DeviceBacking & { readonly directory: string } {
  const root = realpathSync(tmpdir());
  sweepStaleVaults(root);
  const directory = mkdtempSync(
    join(root, `tearleads-bob-and-alice-${process.pid}-`),
  );
  const databaseFile = join(directory, "vault.db");
  const blobDirectory = join(directory, "blobs");
  mkdirSync(blobDirectory);
  const databaseKey = crypto.getRandomValues(new Uint8Array(32));
  let attachment: NativeSqliteDatabase | null = null;
  let status: "open" | "closed" | "removed" = "open";

  const assertOpen = (): void => {
    if (status !== "open") {
      throw new DeviceStorageClosedError(`${identity.databaseId} is closed`);
    }
  };
  const close = (): void => {
    if (status === "open") status = "closed";
    const connection = attachment;
    attachment = null;
    connection?.close();
  };

  const attached = (): NativeSqliteDatabase => {
    if (attachment) return attachment;
    const connection = openNativeMemoryDatabase();
    try {
      // The engine keys its vault as ChaCha20 under the hex of the store key.
      connection.exec({ sql: "PRAGMA cipher='chacha20'" });
      // `mode=rw` keeps the attachment on the file: the in-memory connection
      // would otherwise attach another in-memory database, and must never
      // create a vault the engine has not.
      connection.exec({
        bind: [
          `${pathToFileURL(databaseFile).href}?mode=rw`,
          Buffer.from(databaseKey).toString("hex"),
        ],
        sql: "ATTACH DATABASE ? AS device KEY ?",
      });
    } catch (error) {
      connection.close();
      throw error;
    }
    attachment = connection;
    return connection;
  };

  const exec = (
    statement: string,
    bind: ReadonlyArray<DeviceSqlBinding>,
  ): ReadonlyArray<unknown> => {
    assertOpen();
    try {
      return attached().exec({ bind, sql: statement }).rows;
    } catch (error) {
      // The engine opens the vault unguarded, so the write guard refuses the
      // attachment only while no engine has the vault registered.
      if (error instanceof NativeSqliteError && error.kind === "lock_lost") {
        throw new DeviceStorageClosedError(
          `no engine holds ${identity.databaseId}`,
          { cause: error },
        );
      }
      throw error;
    }
  };

  const sql: DeviceSql = {
    all: (statement, bind = []) => toRecords(exec(statement, bind)),
    run: (statement, bind = []) => {
      exec(statement, bind);
    },
  };

  return {
    close,
    directory,
    destroy() {
      try {
        close();
      } finally {
        if (status !== "removed") {
          status = "removed";
          rmSync(directory, { force: true, recursive: true });
        }
      }
    },
    engineHost: "native",
    persistent: true,
    async openEngineHost() {
      assertOpen();
      return openNativeVaultEngine(
        databaseFile,
        databaseKey,
        blobDirectory,
        identity,
        options ?? {},
      );
    },
    sql,
  };
}

const MAX_MEMORY_INCIDENTS = 1_000;

type MemoryBackingState =
  | { readonly status: "idle" }
  | { readonly status: "open"; readonly host: NativeEngineHost }
  | { readonly status: "engine_closed" }
  | { readonly status: "closed" };

/**
 * One install on `tearleads-native` backed by an in-memory SQLite database and
 * memory blob store, skipping ChaCha20 key derivation and disk journal fsyncs.
 * Refuses reopen (`restart`/`reload`) and raw `DeviceSql` inspection loudly so
 * scenarios that need persisted files or direct SQL opt in explicitly.
 */
export function createNativeMemoryDeviceBacking(
  identity: DeviceStorageIdentity,
  options?: NativeTimingOptions,
): DeviceBacking {
  let state: MemoryBackingState = { status: "idle" };
  const refuseSql = (): never => {
    if (state.status === "closed") {
      throw new DeviceStorageClosedError(`${identity.databaseId} is closed`);
    }
    throw new Error(
      `Direct SQL inspection is unavailable on in-memory device "${identity.databaseId}"; pass \`persistent: true\` or call \`keepPersistentDeviceBacking\`.`,
    );
  };
  const close = (): void => {
    state = { status: "closed" };
  };
  return {
    close,
    destroy: close,
    engineHost: "native",
    listSecurityIncidents() {
      if (state.status !== "open") return [];
      return state.host
        .listSecurityIncidents(MAX_MEMORY_INCIDENTS)
        .map(normalizeSecurityIncident)
        .reverse()
        .sort((left, right) =>
          left.detectedAt < right.detectedAt
            ? -1
            : left.detectedAt > right.detectedAt
              ? 1
              : 0,
        );
    },
    async openEngineHost() {
      if (state.status === "closed") {
        throw new DeviceStorageClosedError(`${identity.databaseId} is closed`);
      }
      if (state.status === "open" || state.status === "engine_closed") {
        throw new Error(
          `Cannot reopen in-memory device "${identity.databaseId}"; pass \`persistent: true\` or call \`keepPersistentDeviceBacking\`.`,
        );
      }
      const timing = options ?? {};
      const host = configureOptionalTestTiming(
        openNativeMemoryEngine(buildNativeEngineOptions(identity, timing)),
        timing,
      );
      state = { host, status: "open" };
      return {
        ...host,
        close() {
          if (state.status === "open" && state.host === host) {
            state = { status: "engine_closed" };
          }
          host.close();
        },
      };
    },
    persistent: false,
    sql: {
      all: refuseSql,
      run: refuseSql,
    },
  };
}
