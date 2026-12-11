import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  createNativeKeychainBackend,
  isNativeLibraryAvailable,
  type NativeKeychainBackend,
  NativeKeychainError,
  nativeLibraryFileName,
  openNativeMemoryDatabase,
  resolveNativeLibraryPath,
  setNativeLibraryPath,
} from "@tearleads/core/native";
import { NativeBlobManager } from "../nativeBlobManager";
import { createNativeBridgeToken } from "../nativeBridgeAuth";
import { createNativeBridgeHandler } from "../nativeBridgeHandler";
import {
  createNativeBridgePreloadScript,
  type ElectrobunNativeBridgeConfig,
} from "../nativeBridgeProtocol";
import { NativeEngineManager } from "../nativeEngineManager";
import {
  ELECTROBUN_KEYSTORE_STATE_FILE,
  type NativeKeystoreAead,
  NativeKeystoreManager,
} from "../nativeKeystoreManager";
import {
  ELECTROBUN_KEYSTORE_MODE_FILE,
  type LinuxKeystoreModeEvent,
  type LinuxKeystoreModeState,
  readPinnedKeystoreModeSync,
  transitionLinuxKeystoreMode,
  writePinnedKeystoreModeSync,
} from "../nativeKeystoreStateFile";
import { NativeSqliteManager } from "../nativeSqliteManager";

export const DEFAULT_ELECTROBUN_KEYCHAIN_SERVICE =
  "com.tearleads.app.dev.local-keyring";
const KEYCHAIN_PROBE_ACCOUNT = "__tearleads_keystore_probe__";

export interface ElectrobunNativeHost {
  readonly bridgeConfig: ElectrobunNativeBridgeConfig;
  readonly close: () => Promise<void>;
  readonly closeSync: () => void;
  readonly handleRequest: (req: Request) => Promise<Response | null>;
  readonly preloadScript: string;
}

export interface ElectrobunNativeHostDeps {
  readonly existsSync?: typeof existsSync | undefined;
  readonly isNativeLibraryAvailable?:
    | typeof isNativeLibraryAvailable
    | undefined;
  readonly keychainAead?: NativeKeystoreAead | undefined;
  readonly keychainBackend?: NativeKeychainBackend | undefined;
  readonly nativeLibraryFileName?: typeof nativeLibraryFileName | undefined;
  readonly openNativeMemoryDatabase?:
    | typeof openNativeMemoryDatabase
    | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly resolveNativeLibraryPath?:
    | typeof resolveNativeLibraryPath
    | undefined;
  readonly setNativeLibraryPath?: typeof setNativeLibraryPath | undefined;
}

interface CoreNativeHostDeps {
  readonly existsSync: typeof existsSync;
  readonly isNativeLibraryAvailable: typeof isNativeLibraryAvailable;
  readonly nativeLibraryFileName: typeof nativeLibraryFileName;
  readonly openNativeMemoryDatabase: typeof openNativeMemoryDatabase;
  readonly resolveNativeLibraryPath: typeof resolveNativeLibraryPath;
  readonly setNativeLibraryPath: typeof setNativeLibraryPath;
}

function configureNativeLibraryPath(
  packageDir: string | undefined,
  deps: CoreNativeHostDeps,
): void {
  if (deps.existsSync(deps.resolveNativeLibraryPath())) {
    return;
  }
  if (!packageDir) {
    return;
  }
  const workspaceLibraryPath = resolve(
    packageDir,
    "../core/pkg/native",
    deps.nativeLibraryFileName(),
  );
  if (deps.existsSync(workspaceLibraryPath)) {
    deps.setNativeLibraryPath(workspaceLibraryPath);
  }
}

function verifyNativeSqliteLoads(deps: CoreNativeHostDeps): void {
  if (!deps.isNativeLibraryAvailable()) {
    throw new Error(
      `Native Tearleads Rust library not found at ${deps.resolveNativeLibraryPath()}.`,
    );
  }
  const probe = deps.openNativeMemoryDatabase();
  probe.close();
}

function probeLinuxKeychainEvent(
  keychain: NativeKeychainBackend,
  service: string,
): LinuxKeystoreModeEvent {
  try {
    keychain.get(service, KEYCHAIN_PROBE_ACCOUNT);
    return { type: "probe-available" };
  } catch (error) {
    // Only an explicitly locked Secret Service daemon stays unpinned and
    // fail-closed on nativeKeystore=true; unavailable or misconfigured daemons
    // (before any OS-keychain keys exist) fall back and pin CryptoKey mode so
    // desktop startup and local key creation are never permanently stuck.
    if (error instanceof NativeKeychainError && error.kind === "locked") {
      return { type: "probe-locked" };
    }
    console.warn(
      "electrobun: Linux D-Bus Secret Service probe failed; pinning Chromium IndexedDB CryptoKey wrapping",
      error instanceof Error ? error.message : String(error),
    );
    return { type: "probe-unavailable" };
  }
}

function readLinuxModeSafely(modeFilePath: string): LinuxKeystoreModeState {
  try {
    const pinnedMode = readPinnedKeystoreModeSync(modeFilePath);
    return pinnedMode ? { status: pinnedMode } : { status: "unprobed" };
  } catch (error) {
    // Never brick desktop startup on a corrupt mode marker; log and re-probe
    // (existing OS-keychain vaults still fail closed via hasExistingKeystoreMarker).
    console.warn(
      "electrobun: ignoring corrupt native keystore mode marker and re-probing",
      error instanceof Error ? error.message : String(error),
    );
    return { status: "unprobed" };
  }
}

function resolveNativeKeystoreEnabled(input: {
  readonly hasExistingKeystoreMarker: boolean;
  readonly keychain: NativeKeychainBackend;
  readonly modeFilePath: string;
  readonly nativeStorage: boolean;
  readonly platform: NodeJS.Platform;
  readonly service: string;
}): boolean {
  if (!input.nativeStorage) {
    return false;
  }
  // macOS Security.framework and Windows Credential Manager are always present
  // in user sessions; only Linux desktop environments may run headlessly
  // without a D-Bus Secret Service daemon (e.g. minimal containers).
  if (input.platform !== "linux") {
    return true;
  }
  const initialState = readLinuxModeSafely(input.modeFilePath);
  if (initialState.status !== "unprobed") {
    return initialState.status === "os-keychain";
  }
  const event: LinuxKeystoreModeEvent = input.hasExistingKeystoreMarker
    ? { type: "existing-keys-marker" }
    : probeLinuxKeychainEvent(input.keychain, input.service);
  const resolution = transitionLinuxKeystoreMode(initialState, event);
  if (resolution.persistMode !== null) {
    writePinnedKeystoreModeSync(input.modeFilePath, resolution.persistMode);
  }
  return resolution.nativeKeystore;
}

function createNativeStorageManagers(
  nativeStorage: boolean,
  nativeKeystore: boolean,
  paths: {
    readonly blobsDir: string;
    readonly engineDir: string;
    readonly keystoreModeFile: string;
    readonly keystoreStateFile: string;
    readonly sqliteDir: string;
  },
  keystoreOptions: {
    readonly aead?: NativeKeystoreAead | undefined;
    readonly keychain: NativeKeychainBackend;
    readonly service: string;
  },
): {
  readonly blobManager: NativeBlobManager | null;
  readonly engineManager: NativeEngineManager | null;
  readonly keystoreManager: NativeKeystoreManager | null;
  readonly sqliteManager: NativeSqliteManager | null;
} {
  if (!nativeStorage) {
    return {
      blobManager: null,
      engineManager: null,
      keystoreManager: null,
      sqliteManager: null,
    };
  }
  const keystoreManager = nativeKeystore
    ? new NativeKeystoreManager({
        aead: keystoreOptions.aead,
        keychain: keystoreOptions.keychain,
        service: keystoreOptions.service,
        stateFilePath: paths.keystoreStateFile,
      })
    : null;
  const blobManager = new NativeBlobManager(paths.blobsDir);
  let engineManager: NativeEngineManager | null = null;
  const wipeKeystoreArtifacts = async () => {
    await keystoreManager?.wipeAll();
    await rm(paths.keystoreModeFile, { force: true });
  };
  const sqliteManager = new NativeSqliteManager({
    hasSiblingOpenPersistent: () =>
      engineManager?.hasOpenPersistentConnection() ?? false,
    onWipeBlobs: async () => {
      await engineManager?.wipeOwnStorage();
      await blobManager.wipeAll();
      await wipeKeystoreArtifacts();
    },
    sqliteDir: paths.sqliteDir,
  });
  engineManager = new NativeEngineManager({
    engineDir: paths.engineDir,
    hasSiblingOpenPersistent: () => sqliteManager.hasOpenPersistentConnection(),
    onWipeSiblingStorage: async () => {
      await sqliteManager.wipeOwnStorage();
      await blobManager.wipeAll();
      await wipeKeystoreArtifacts();
    },
  });
  return { blobManager, engineManager, keystoreManager, sqliteManager };
}

function resolveNativeStorageEnabled(input: {
  readonly deps: CoreNativeHostDeps;
  readonly hasExistingNativeStore: boolean;
  readonly requireNativeStorage: boolean;
}): boolean {
  const mustUseNativeStorage =
    input.requireNativeStorage || input.hasExistingNativeStore;
  if (mustUseNativeStorage) {
    verifyNativeSqliteLoads(input.deps);
    return true;
  }
  if (!input.deps.isNativeLibraryAvailable()) {
    return false;
  }
  try {
    verifyNativeSqliteLoads(input.deps);
    return true;
  } catch (error) {
    console.warn(
      "electrobun: optional native Rust library failed probe; falling back to SQLite worker",
      error,
    );
    return false;
  }
}

/**
 * Greenfield desktop storage host: boots Electrobun directly onto native Rust
 * `SQLite3MultipleCiphers`, atomic disk blobs, and OS Keychain / Credential
 * Manager wrapping keys under `Utils.paths.userData` (no legacy OPFS
 * migration). When `requireNativeStorage` is true or native store directories
 * already exist on disk, any native load failure aborts startup instead of
 * silently opening a separate OPFS copy.
 */
function resolveCoreDeps(
  overrides: ElectrobunNativeHostDeps,
): CoreNativeHostDeps {
  return {
    existsSync: overrides.existsSync ?? existsSync,
    isNativeLibraryAvailable:
      overrides.isNativeLibraryAvailable ?? isNativeLibraryAvailable,
    nativeLibraryFileName:
      overrides.nativeLibraryFileName ?? nativeLibraryFileName,
    openNativeMemoryDatabase:
      overrides.openNativeMemoryDatabase ?? openNativeMemoryDatabase,
    resolveNativeLibraryPath:
      overrides.resolveNativeLibraryPath ?? resolveNativeLibraryPath,
    setNativeLibraryPath:
      overrides.setNativeLibraryPath ?? setNativeLibraryPath,
  };
}

function resolveNativeHostPaths(
  userDataDir: string,
  checkExists: typeof existsSync,
) {
  const engineDir = join(userDataDir, "native-engine");
  const sqliteDir = join(userDataDir, "native-sqlite");
  const blobsDir = join(userDataDir, "native-blobs");
  const keystoreStateFile = join(userDataDir, ELECTROBUN_KEYSTORE_STATE_FILE);
  const keystoreModeFile = join(userDataDir, ELECTROBUN_KEYSTORE_MODE_FILE);
  const hasExistingKeystoreMarker = checkExists(keystoreStateFile);
  const hasExistingNativeStore =
    checkExists(engineDir) ||
    checkExists(sqliteDir) ||
    checkExists(blobsDir) ||
    hasExistingKeystoreMarker ||
    checkExists(keystoreModeFile);
  return {
    blobsDir,
    engineDir,
    hasExistingKeystoreMarker,
    hasExistingNativeStore,
    keystoreModeFile,
    keystoreStateFile,
    sqliteDir,
  };
}

export function createElectrobunNativeHost(
  options: {
    readonly allowedHost: string;
    readonly allowedOrigin: string;
    readonly keychainService?: string | undefined;
    readonly packageDir: string | undefined;
    readonly requireNativeStorage: boolean;
    readonly userDataDir: string;
  },
  overrides: ElectrobunNativeHostDeps = {},
): ElectrobunNativeHost {
  const coreDeps = resolveCoreDeps(overrides);
  const platform = overrides.platform ?? process.platform;
  const keychain = overrides.keychainBackend ?? createNativeKeychainBackend();
  const keychainService =
    options.keychainService ?? DEFAULT_ELECTROBUN_KEYCHAIN_SERVICE;

  configureNativeLibraryPath(options.packageDir, coreDeps);

  const paths = resolveNativeHostPaths(
    options.userDataDir,
    coreDeps.existsSync,
  );
  const nativeStorage = resolveNativeStorageEnabled({
    deps: coreDeps,
    hasExistingNativeStore: paths.hasExistingNativeStore,
    requireNativeStorage: options.requireNativeStorage,
  });
  const nativeKeystore = resolveNativeKeystoreEnabled({
    hasExistingKeystoreMarker: paths.hasExistingKeystoreMarker,
    keychain,
    modeFilePath: paths.keystoreModeFile,
    nativeStorage,
    platform,
    service: keychainService,
  });

  const token = createNativeBridgeToken();
  const { blobManager, engineManager, keystoreManager, sqliteManager } =
    createNativeStorageManagers(nativeStorage, nativeKeystore, paths, {
      aead: overrides.keychainAead,
      keychain,
      service: keychainService,
    });

  const bridgeConfig: ElectrobunNativeBridgeConfig = {
    nativeKeystore,
    nativeStorage,
    token,
  };
  const preloadScript = createNativeBridgePreloadScript(
    bridgeConfig,
    options.allowedOrigin,
  );
  const handleRequest = createNativeBridgeHandler({
    authPolicy: {
      allowedHost: options.allowedHost,
      allowedOrigin: options.allowedOrigin,
      token,
    },
    blobManager,
    engineManager,
    keystoreManager,
    onStorageWipe: () => rm(paths.keystoreModeFile, { force: true }),
    sqliteManager,
  });

  return {
    bridgeConfig,
    async close() {
      engineManager?.closeAll();
      sqliteManager?.closeAll();
      await blobManager?.closeAll();
    },
    closeSync() {
      engineManager?.closeAll();
      sqliteManager?.closeAll();
    },
    handleRequest,
    preloadScript,
  };
}
