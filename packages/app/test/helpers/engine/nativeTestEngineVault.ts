import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDirectEngineTransport,
  createEngineClient,
  type EngineClient,
} from "@tearleads/client-sdk";
import {
  type NativeEngineHost,
  type NativeEngineOpenOptions,
  type NativeSqlRow,
  type NativeSqlRowValue,
  openNativeMemoryEngine,
  openNativePersistentDatabase,
  openNativePersistentEngine,
} from "@tearleads/core/native";
import {
  transitionVault,
  type VaultEvent,
  type VaultLifecycle,
  vaultOpenRefusal,
} from "./nativeTestEngineVaultMachine";
import {
  recordTestEngineVaultMisuse,
  registerTestEngineVaultCleanup,
  runEveryCleanup,
} from "./testEngineVaultHooks";
import { createTestSyncNetwork } from "./testSyncNetwork";

/**
 * One named database of a test, on the native engine.
 *
 * A vault holds one engine at a time. By default it is the engine's own
 * in-memory database, which is gone when that engine closes, so the vault
 * cannot be opened again. A `reopenable` vault is an encrypted SQLite file and
 * a blob directory in a temporary directory of this process: closing its
 * engine and opening it again reads what the first engine wrote, as a restart
 * does. It costs a key derivation on each open and a journal on each write.
 */
export interface NativeTestEngineVault {
  /** Closes the vault's engine, if open, and deletes its files. */
  destroy(): void;
  /**
   * Runs one statement on a reopenable vault's SQLite file. The engine must
   * be closed: the native library allows one connection to a file in a
   * process and has no SQL command.
   */
  execSql(sql: string, bind?: ReadonlyArray<NativeSqlRowValue>): NativeSqlRow[];
}

interface NativeVaultEngineOptions {
  readonly allowLocalSeeding?: boolean | undefined;
  readonly blobKey?: Uint8Array | undefined;
  readonly blobNamespace: string;
  readonly runtimePeerSeed: string;
}

interface VaultFiles {
  readonly blobDirectory: string;
  readonly databaseFile: string;
  readonly directory: string;
  readonly key: Uint8Array;
}

interface VaultRecord {
  /** Null for an in-memory vault. */
  readonly files: VaultFiles | null;
  /** Names the vault in an error: the `dbName` it stands for. */
  readonly label: string;
  lifecycle: VaultLifecycle<NativeEngineHost>;
}

const WASM_HINT =
  "A test that needs SQL beside a live engine, or two live engines on one vault, uses the WASM host in wasmTestEngine.ts.";

const vaultRecords = new WeakMap<NativeTestEngineVault, VaultRecord>();
const liveVaults = new Set<NativeTestEngineVault>();
let vaultRoot: string | null = null;
let nextVaultIndex = 0;

function allocateVaultFiles(): VaultFiles {
  // One root for this process: `bun test --parallel` workers are separate
  // processes, so two workers never share a vault path.
  vaultRoot ??= mkdtempSync(join(tmpdir(), "tl-test-vault-"));
  const directory = join(vaultRoot, String(nextVaultIndex));
  nextVaultIndex += 1;
  const blobDirectory = join(directory, "blobs");
  mkdirSync(blobDirectory, { recursive: true });
  return {
    blobDirectory,
    databaseFile: join(directory, "vault.sqlite3"),
    directory,
    key: crypto.getRandomValues(new Uint8Array(32)),
  };
}

/** The directory holding this process's reopenable vaults, once one exists. */
export function nativeTestEngineVaultRoot(): string | null {
  return vaultRoot;
}

function recordOf(vault: NativeTestEngineVault): VaultRecord {
  const record = vaultRecords.get(vault);
  if (!record) {
    throw new Error("Unknown test engine vault.");
  }
  return record;
}

function dispatch(
  record: VaultRecord,
  event: VaultEvent<NativeEngineHost>,
): void {
  record.lifecycle = transitionVault(
    record.lifecycle,
    event,
    record.files !== null,
  );
}

const OPEN_REFUSALS = {
  held: (label: string) =>
    `Cannot open a second engine on test engine vault "${label}" while its first is open: the native library allows one connection to a vault in a process. Close the first engine client. ${WASM_HINT}`,
  spent: (label: string) =>
    `Cannot reopen in-memory test engine vault "${label}": its engine closed, and what it held went with it. A test that closes a vault's engine and opens the vault again (a restart, a lock, an identity switch) creates its engine factory with \`reopenable: true\` or a \`namespace\`, which keeps each vault in a file.`,
} as const;

/** Throws unless the vault can open an engine now. */
function assertVaultCanOpen(record: VaultRecord): void {
  const refusal = vaultOpenRefusal(record.lifecycle);
  if (refusal === null) {
    return;
  }
  if (refusal === "destroyed") {
    throw new Error(`Test engine vault "${record.label}" has been destroyed.`);
  }
  const message = OPEN_REFUSALS[refusal](record.label);
  // The record fails the test even when the app absorbs the thrown error.
  recordTestEngineVaultMisuse(message);
  throw new Error(message);
}

export function createNativeTestEngineVault(options: {
  /** Names the vault in an error, as its `dbName` does. */
  readonly label: string;
  readonly reopenable: boolean;
}): NativeTestEngineVault {
  const record: VaultRecord = {
    files: options.reopenable ? allocateVaultFiles() : null,
    label: options.label,
    lifecycle: { status: "idle" },
  };
  const vault: NativeTestEngineVault = {
    destroy() {
      const { files, lifecycle } = record;
      if (lifecycle.status === "destroyed") return;
      liveVaults.delete(vault);
      try {
        if (lifecycle.status === "open" || lifecycle.status === "closing") {
          lifecycle.host.close();
        }
      } finally {
        dispatch(record, { type: "destroyed" });
        if (files) {
          files.key.fill(0);
          rmSync(files.directory, { force: true, recursive: true });
        }
      }
    },
    execSql(sql, bind) {
      const { files, label, lifecycle } = record;
      if (!files) {
        throw new Error(
          `Cannot run SQL on in-memory test engine vault "${label}": create it reopenable.`,
        );
      }
      if (lifecycle.status !== "idle") {
        throw new Error(
          `Cannot run SQL on test engine vault "${label}" while it is ${lifecycle.status}: the native library allows one connection to a vault file in a process. ${WASM_HINT}`,
        );
      }
      const database = openNativePersistentDatabase(
        files.databaseFile,
        files.key,
      );
      try {
        const { rows } = database.exec({
          ...(bind ? { bind } : {}),
          rowMode: "object",
          sql,
        });
        return rows as NativeSqlRow[];
      } finally {
        database.close();
      }
    },
  };
  vaultRecords.set(vault, record);
  liveVaults.add(vault);
  return vault;
}

/** Opens the vault's engine; `close()` on the returned host frees the vault. */
export function openNativeVaultEngineHost(
  vault: NativeTestEngineVault,
  options: NativeVaultEngineOptions,
): NativeEngineHost {
  const record = recordOf(vault);
  assertVaultCanOpen(record);
  const engineOptions: NativeEngineOpenOptions & {
    readonly blobEncryption: NonNullable<
      NativeEngineOpenOptions["blobEncryption"]
    >;
  } = {
    ...(options.allowLocalSeeding ? { allowLocalSeeding: true } : {}),
    blobEncryption: {
      key: options.blobKey ?? new Uint8Array(32).fill(0x5a),
      namespace: options.blobNamespace,
    },
    runtimePeerSeed: options.runtimePeerSeed,
  };
  const engine = record.files
    ? openNativePersistentEngine(
        record.files.databaseFile,
        record.files.key,
        record.files.blobDirectory,
        engineOptions,
      )
    : openNativeMemoryEngine(engineOptions);
  const host: NativeEngineHost = {
    ...engine,
    close() {
      try {
        engine.close();
      } finally {
        dispatch(record, { host, type: "engineClosed" });
      }
    },
  };
  dispatch(record, { host, type: "engineOpened" });
  return host;
}

/**
 * Opens an `EngineClient` on the vault, syncing through `globalThis.fetch` and
 * `globalThis.WebSocket`. A close already started on the vault's previous
 * client finishes first.
 */
export async function openNativeVaultEngineClient(
  vault: NativeTestEngineVault,
  options: NativeVaultEngineOptions & {
    readonly deleteDatabase: () => void;
    readonly wsUrl: string | undefined;
  },
): Promise<EngineClient> {
  const record = recordOf(vault);
  // Another opener may take and close the vault while this one resumes.
  while (record.lifecycle.status === "closing") {
    await record.lifecycle.closed;
  }
  const host = openNativeVaultEngineHost(vault, options);
  const transport = createDirectEngineTransport(host, {
    ...(options.allowLocalSeeding ? { allowLocalSeeding: true } : {}),
    closeHostOnClose: true,
    deleteDatabase: options.deleteDatabase,
    syncNetwork: createTestSyncNetwork(options.wsUrl),
  });
  return createEngineClient({
    ...transport,
    close() {
      const closing = Promise.resolve(transport.close?.());
      dispatch(record, {
        closed: closing.catch(() => undefined),
        host,
        type: "closeStarted",
      });
      return closing;
    },
  });
}

/**
 * Closes every open vault engine and removes every vault file this process
 * made. The preload runs it after each test file as well, so a suite that
 * fails before its own cleanup, or has none, still leaves no vault behind;
 * `bun test` runs no `process` exit listener.
 */
function destroyNativeTestEngineVaults(): void {
  runEveryCleanup([
    ...Array.from(liveVaults, (vault) => () => vault.destroy()),
    () => {
      const root = vaultRoot;
      vaultRoot = null;
      if (root !== null) {
        rmSync(root, { force: true, recursive: true });
      }
    },
  ]);
}

registerTestEngineVaultCleanup(destroyNativeTestEngineVaults);
