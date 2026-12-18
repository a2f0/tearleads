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
  recordTestEngineVaultMisuse,
  setTestEngineVaultCleanup,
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

interface VaultState {
  /** A close an engine client has started; the next open waits for it. */
  closing: Promise<void> | null;
  /** Null for an in-memory vault. */
  readonly files: VaultFiles | null;
  host: NativeEngineHost | null;
  /** Names the vault in an error: the `dbName` it stands for. */
  readonly label: string;
  /** Whether an in-memory vault's one engine has been opened. */
  memoryEngineOpened: boolean;
}

const WASM_HINT =
  "A test that needs SQL beside a live engine, or two live engines on one vault, uses the WASM host in wasmTestEngine.ts.";

const vaultStates = new WeakMap<NativeTestEngineVault, VaultState>();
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

/** Fails the open, and the test with it even when the app absorbs that. */
function refuseVaultOpen(message: string): never {
  recordTestEngineVaultMisuse(message);
  throw new Error(message);
}

function stateOf(vault: NativeTestEngineVault): VaultState {
  const state = vaultStates.get(vault);
  if (!state) {
    throw new Error("The test engine vault has been destroyed.");
  }
  return state;
}

export function createNativeTestEngineVault(options: {
  /** Names the vault in an error, as its `dbName` does. */
  readonly label: string;
  readonly reopenable: boolean;
}): NativeTestEngineVault {
  const state: VaultState = {
    closing: null,
    files: options.reopenable ? allocateVaultFiles() : null,
    host: null,
    label: options.label,
    memoryEngineOpened: false,
  };
  const vault: NativeTestEngineVault = {
    destroy() {
      if (!liveVaults.delete(vault)) return;
      vaultStates.delete(vault);
      try {
        state.host?.close();
      } finally {
        state.host = null;
        if (state.files) {
          state.files.key.fill(0);
          rmSync(state.files.directory, { force: true, recursive: true });
        }
      }
    },
    execSql(sql, bind) {
      const { files, host } = stateOf(vault);
      if (!files) {
        throw new Error(
          "Cannot run SQL on an in-memory test engine vault: create it reopenable.",
        );
      }
      if (host !== null) {
        throw new Error(
          `Cannot run SQL on a test engine vault whose engine is open: the native library allows one connection to a vault file in a process. ${WASM_HINT}`,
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
  vaultStates.set(vault, state);
  liveVaults.add(vault);
  return vault;
}

function openVaultEngine(
  state: VaultState,
  options: NativeEngineOpenOptions & {
    readonly blobEncryption: NonNullable<
      NativeEngineOpenOptions["blobEncryption"]
    >;
  },
): NativeEngineHost {
  if (state.host !== null) {
    refuseVaultOpen(
      `Cannot open a second engine on test engine vault "${state.label}" while its first is open: the native library allows one connection to a vault in a process. Close the first engine client. ${WASM_HINT}`,
    );
  }
  if (state.files) {
    return openNativePersistentEngine(
      state.files.databaseFile,
      state.files.key,
      state.files.blobDirectory,
      options,
    );
  }
  if (state.memoryEngineOpened) {
    refuseVaultOpen(
      `Cannot reopen in-memory test engine vault "${state.label}": its engine closed, and what it held went with it. A test that closes a vault's engine and opens the vault again (a restart, a lock, an identity switch) creates its engine factory with \`reopenable: true\` or a \`namespace\`, which keeps each vault in a file.`,
    );
  }
  state.memoryEngineOpened = true;
  return openNativeMemoryEngine(options);
}

/** Opens the vault's engine; `close()` on the returned host frees the vault. */
export function openNativeVaultEngineHost(
  vault: NativeTestEngineVault,
  options: NativeVaultEngineOptions,
): NativeEngineHost {
  const state = stateOf(vault);
  const host = openVaultEngine(state, {
    ...(options.allowLocalSeeding ? { allowLocalSeeding: true } : {}),
    blobEncryption: {
      key: options.blobKey ?? new Uint8Array(32).fill(0x5a),
      namespace: options.blobNamespace,
    },
    runtimePeerSeed: options.runtimePeerSeed,
  });
  const tracked: NativeEngineHost = {
    ...host,
    close() {
      host.close();
      if (state.host === tracked) {
        state.host = null;
      }
    },
  };
  state.host = tracked;
  return tracked;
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
  const state = stateOf(vault);
  await state.closing;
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
      state.closing = closing.catch(() => undefined);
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
export function destroyNativeTestEngineVaults(): void {
  for (const vault of Array.from(liveVaults)) {
    vault.destroy();
  }
  if (vaultRoot !== null) {
    rmSync(vaultRoot, { force: true, recursive: true });
    vaultRoot = null;
  }
}

setTestEngineVaultCleanup(destroyNativeTestEngineVaults);
