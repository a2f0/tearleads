import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statfsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  type NativeSqliteDatabase,
  NativeSqliteError,
  openNativeMemoryDatabase,
  openNativePersistentEngine,
} from "@tearleads/core/native";
import {
  type DeviceBacking,
  type DeviceSql,
  type DeviceSqlBinding,
  DeviceStorageClosedError,
  type DeviceStorageIdentity,
} from "./engineDeviceTypes";

const SHARED_MEMORY_DIRECTORY = "/dev/shm";
/** A whole run's vaults stay far below this; a container's default 64 MiB does not qualify. */
const SHARED_MEMORY_MIN_FREE_BYTES = 512 * 1024 * 1024;

/**
 * The engine syncs its database file to disk on every commit. On a Linux CI
 * runner's disk that costs as much as leaving the WASM host saves, and a
 * vault never has to outlive its test process, so on Linux vaults go on the
 * memory-backed `/dev/shm` when it has room. Everywhere else they go in the
 * temporary directory.
 */
export function chooseVaultRoot(input: {
  readonly platform: string;
  readonly sharedMemoryFreeBytes: number | null;
  readonly temporaryDirectory: string;
}): string {
  const roomy =
    input.sharedMemoryFreeBytes !== null &&
    input.sharedMemoryFreeBytes >= SHARED_MEMORY_MIN_FREE_BYTES;
  return input.platform === "linux" && roomy
    ? SHARED_MEMORY_DIRECTORY
    : input.temporaryDirectory;
}

function sharedMemoryFreeBytes(): number | null {
  try {
    const { bavail, bsize } = statfsSync(SHARED_MEMORY_DIRECTORY);
    return bavail * bsize;
  } catch {
    return null;
  }
}

/** The directory this process creates its vaults in. */
export function vaultRoot(): string {
  return realpathSync(
    chooseVaultRoot({
      platform: process.platform,
      sharedMemoryFreeBytes:
        process.platform === "linux" ? sharedMemoryFreeBytes() : null,
      temporaryDirectory: tmpdir(),
    }),
  );
}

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
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) continue;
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

/**
 * One install on `tearleads-native`: a ChaCha20-encrypted SQLite file and a
 * blob directory in a directory of its own under `vaultRoot`, which a
 * restart reopens and `destroy` removes once the engine has closed.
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
): DeviceBacking & { readonly directory: string } {
  const root = vaultRoot();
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
    async openEngineHost() {
      assertOpen();
      return openNativePersistentEngine(
        databaseFile,
        databaseKey,
        blobDirectory,
        {
          blobEncryption: {
            key: identity.blobKey,
            namespace: identity.databaseId,
          },
          runtimePeerSeed: identity.runtimePeerSeed,
        },
      );
    },
    sql,
  };
}
