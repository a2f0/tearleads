import { existsSync } from "node:fs";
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
import { NativeSqliteManager } from "../nativeSqliteManager";

const DEFAULT_KEYCHAIN_SERVICE = "com.tearleads.app.dev.local-keyring";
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

function resolveNativeKeystoreEnabled(input: {
  readonly hasExistingKeystoreMarker: boolean;
  readonly keychain: NativeKeychainBackend;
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
  try {
    input.keychain.get(input.service, KEYCHAIN_PROBE_ACCOUNT);
    return true;
  } catch (error) {
    if (
      error instanceof NativeKeychainError &&
      error.kind === "unavailable" &&
      !input.hasExistingKeystoreMarker
    ) {
      console.warn(
        "electrobun: Linux D-Bus Secret Service is unavailable; using Chromium IndexedDB CryptoKey wrapping",
        error.message,
      );
      return false;
    }
    // Locked keyrings or vaults previously initialized with OS keychain must
    // stay on nativeKeystore=true so they fail closed instead of switching stores.
    return true;
  }
}

function createNativeStorageManagers(
  nativeStorage: boolean,
  nativeKeystore: boolean,
  paths: {
    readonly blobsDir: string;
    readonly engineDir: string;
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
  const sqliteManager = new NativeSqliteManager({
    hasSiblingOpenPersistent: () =>
      engineManager?.hasOpenPersistentConnection() ?? false,
    onWipeBlobs: async () => {
      await engineManager?.wipeOwnStorage();
      await blobManager.wipeAll();
      await keystoreManager?.wipeAll();
    },
    sqliteDir: paths.sqliteDir,
  });
  engineManager = new NativeEngineManager({
    engineDir: paths.engineDir,
    hasSiblingOpenPersistent: () => sqliteManager.hasOpenPersistentConnection(),
    onWipeSiblingStorage: async () => {
      await sqliteManager.wipeOwnStorage();
      await blobManager.wipeAll();
      await keystoreManager?.wipeAll();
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
  const coreDeps: CoreNativeHostDeps = {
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
  const platform = overrides.platform ?? process.platform;
  const keychain = overrides.keychainBackend ?? createNativeKeychainBackend();
  const keychainService = options.keychainService ?? DEFAULT_KEYCHAIN_SERVICE;

  configureNativeLibraryPath(options.packageDir, coreDeps);

  const engineDir = join(options.userDataDir, "native-engine");
  const sqliteDir = join(options.userDataDir, "native-sqlite");
  const blobsDir = join(options.userDataDir, "native-blobs");
  const keystoreStateFile = join(
    options.userDataDir,
    ELECTROBUN_KEYSTORE_STATE_FILE,
  );
  const hasExistingKeystoreMarker = coreDeps.existsSync(keystoreStateFile);
  const hasExistingNativeStore =
    coreDeps.existsSync(engineDir) ||
    coreDeps.existsSync(sqliteDir) ||
    coreDeps.existsSync(blobsDir) ||
    hasExistingKeystoreMarker;

  const nativeStorage = resolveNativeStorageEnabled({
    deps: coreDeps,
    hasExistingNativeStore,
    requireNativeStorage: options.requireNativeStorage,
  });
  const nativeKeystore = resolveNativeKeystoreEnabled({
    hasExistingKeystoreMarker,
    keychain,
    nativeStorage,
    platform,
    service: keychainService,
  });

  const token = createNativeBridgeToken();
  const { blobManager, engineManager, keystoreManager, sqliteManager } =
    createNativeStorageManagers(
      nativeStorage,
      nativeKeystore,
      { blobsDir, engineDir, keystoreStateFile, sqliteDir },
      { aead: overrides.keychainAead, keychain, service: keychainService },
    );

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
