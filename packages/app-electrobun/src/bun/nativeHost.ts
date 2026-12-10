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
import { NativeSqliteManager } from "../nativeSqliteManager";

export interface ElectrobunNativeHost {
  readonly bridgeConfig: ElectrobunNativeBridgeConfig;
  readonly close: () => Promise<void>;
  readonly closeSync: () => void;
  readonly handleRequest: (req: Request) => Promise<Response | null>;
  readonly preloadScript: string;
}

function configureNativeLibraryPath(packageDir: string | undefined): void {
  if (existsSync(resolveNativeLibraryPath())) {
    return;
  }
  if (!packageDir) {
    return;
  }
  const workspaceLibraryPath = resolve(
    packageDir,
    "../core/pkg/native",
    nativeLibraryFileName(),
  );
  if (existsSync(workspaceLibraryPath)) {
    setNativeLibraryPath(workspaceLibraryPath);
  }
}

function verifyNativeSqliteLoads(): void {
  if (!isNativeLibraryAvailable()) {
    throw new Error(
      `Native Tearleads Rust library not found at ${resolveNativeLibraryPath()}.`,
    );
  }
  const probe = openNativeMemoryDatabase();
  probe.close();
}

export function createElectrobunNativeHost(options: {
  readonly allowedHost: string;
  readonly allowedOrigin: string;
  readonly packageDir: string | undefined;
  readonly requireNativeStorage: boolean;
  readonly userDataDir: string;
}): ElectrobunNativeHost {
  configureNativeLibraryPath(options.packageDir);

  const sqliteDir = join(options.userDataDir, "native-sqlite");
  const blobsDir = join(options.userDataDir, "native-blobs");
  const hasExistingNativeStore = existsSync(sqliteDir) || existsSync(blobsDir);
  const mustUseNativeStorage =
    options.requireNativeStorage || hasExistingNativeStore;

  let nativeStorage = false;
  if (mustUseNativeStorage) {
    // Fail closed rather than silently booting into a separate OPFS copy.
    verifyNativeSqliteLoads();
    nativeStorage = true;
  } else if (isNativeLibraryAvailable()) {
    verifyNativeSqliteLoads();
    nativeStorage = true;
  }

  const token = createNativeBridgeToken();
  const blobManager = nativeStorage ? new NativeBlobManager(blobsDir) : null;
  const sqliteManager = nativeStorage
    ? new NativeSqliteManager({
        onWipeBlobs: () => blobManager?.wipeAll() ?? Promise.resolve(),
        sqliteDir,
      })
    : null;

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
    sqliteManager,
  });

  return {
    bridgeConfig,
    async close() {
      sqliteManager?.closeAll();
      await blobManager?.closeAll();
    },
    closeSync() {
      sqliteManager?.closeAll();
    },
    handleRequest,
    preloadScript,
  };
}
