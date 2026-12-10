import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  isNativeLibraryAvailable,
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
import { NativeSqliteManager } from "../nativeSqliteManager";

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
  readonly nativeLibraryFileName?: typeof nativeLibraryFileName | undefined;
  readonly openNativeMemoryDatabase?:
    | typeof openNativeMemoryDatabase
    | undefined;
  readonly resolveNativeLibraryPath?:
    | typeof resolveNativeLibraryPath
    | undefined;
  readonly setNativeLibraryPath?: typeof setNativeLibraryPath | undefined;
}

function configureNativeLibraryPath(
  packageDir: string | undefined,
  deps: Required<ElectrobunNativeHostDeps>,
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

function verifyNativeSqliteLoads(
  deps: Required<ElectrobunNativeHostDeps>,
): void {
  if (!deps.isNativeLibraryAvailable()) {
    throw new Error(
      `Native Tearleads Rust library not found at ${deps.resolveNativeLibraryPath()}.`,
    );
  }
  const probe = deps.openNativeMemoryDatabase();
  probe.close();
}

function createNativeStorageManagers(
  nativeStorage: boolean,
  paths: {
    readonly blobsDir: string;
    readonly engineDir: string;
    readonly sqliteDir: string;
  },
): {
  readonly blobManager: NativeBlobManager | null;
  readonly engineManager: NativeEngineManager | null;
  readonly sqliteManager: NativeSqliteManager | null;
} {
  if (!nativeStorage) {
    return { blobManager: null, engineManager: null, sqliteManager: null };
  }
  const blobManager = new NativeBlobManager(paths.blobsDir);
  let engineManager: NativeEngineManager | null = null;
  const sqliteManager = new NativeSqliteManager({
    hasSiblingOpenPersistent: () =>
      engineManager?.hasOpenPersistentConnection() ?? false,
    onWipeBlobs: async () => {
      await engineManager?.wipeOwnStorage();
      await blobManager.wipeAll();
    },
    sqliteDir: paths.sqliteDir,
  });
  engineManager = new NativeEngineManager({
    engineDir: paths.engineDir,
    hasSiblingOpenPersistent: () => sqliteManager.hasOpenPersistentConnection(),
    onWipeSiblingStorage: async () => {
      await sqliteManager.wipeOwnStorage();
      await blobManager.wipeAll();
    },
  });
  return { blobManager, engineManager, sqliteManager };
}

/**
 * Greenfield desktop storage host: boots Electrobun directly onto native Rust
 * `SQLite3MultipleCiphers` and atomic disk blobs under `Utils.paths.userData`
 * (no legacy OPFS migration). When `requireNativeStorage` is true or native
 * store directories already exist on disk, any native load failure aborts
 * startup instead of silently opening a separate OPFS copy.
 */
export function createElectrobunNativeHost(
  options: {
    readonly allowedHost: string;
    readonly allowedOrigin: string;
    readonly packageDir: string | undefined;
    readonly requireNativeStorage: boolean;
    readonly userDataDir: string;
  },
  overrides: ElectrobunNativeHostDeps = {},
): ElectrobunNativeHost {
  const deps: Required<ElectrobunNativeHostDeps> = {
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

  configureNativeLibraryPath(options.packageDir, deps);

  const engineDir = join(options.userDataDir, "native-engine");
  const sqliteDir = join(options.userDataDir, "native-sqlite");
  const blobsDir = join(options.userDataDir, "native-blobs");
  const hasExistingNativeStore =
    deps.existsSync(engineDir) ||
    deps.existsSync(sqliteDir) ||
    deps.existsSync(blobsDir);
  const mustUseNativeStorage =
    options.requireNativeStorage || hasExistingNativeStore;

  let nativeStorage = false;
  if (mustUseNativeStorage) {
    verifyNativeSqliteLoads(deps);
    nativeStorage = true;
  } else if (deps.isNativeLibraryAvailable()) {
    try {
      verifyNativeSqliteLoads(deps);
      nativeStorage = true;
    } catch (error) {
      console.warn(
        "electrobun: optional native Rust library failed probe; falling back to SQLite worker",
        error,
      );
      nativeStorage = false;
    }
  }

  const token = createNativeBridgeToken();
  const { blobManager, engineManager, sqliteManager } =
    createNativeStorageManagers(nativeStorage, {
      blobsDir,
      engineDir,
      sqliteDir,
    });

  const bridgeConfig: ElectrobunNativeBridgeConfig = {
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
