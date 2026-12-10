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
import type { ElectrobunNativeBridgeConfig } from "../nativeBridgeProtocol";
import { NativeKeychainManager } from "../nativeKeychainManager";
import { NativeSqliteManager } from "../nativeSqliteManager";

export interface ElectrobunNativeHost {
  readonly bridgeConfig: ElectrobunNativeBridgeConfig;
  readonly close: () => Promise<void>;
  readonly closeSync: () => void;
  readonly handleRequest: (req: Request) => Promise<Response | null>;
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

function verifyNativeSqliteLoads(): boolean {
  if (!isNativeLibraryAvailable()) {
    return false;
  }
  try {
    const probe = openNativeMemoryDatabase();
    probe.close();
    return true;
  } catch (error) {
    console.warn(
      "electrobun: native Rust library failed startup probe; falling back to SQLite worker",
      error,
    );
    return false;
  }
}

export function createElectrobunNativeHost(options: {
  readonly allowedHost: string;
  readonly allowedOrigin: string;
  readonly packageDir: string | undefined;
  readonly userDataDir: string;
}): ElectrobunNativeHost {
  configureNativeLibraryPath(options.packageDir);

  const token = createNativeBridgeToken();
  const nativeStorage = verifyNativeSqliteLoads();
  const blobManager = nativeStorage
    ? new NativeBlobManager(join(options.userDataDir, "native-blobs"))
    : null;
  const sqliteManager = nativeStorage
    ? new NativeSqliteManager({
        onWipeBlobs: () => blobManager?.wipeAll() ?? Promise.resolve(),
        sqliteDir: join(options.userDataDir, "native-sqlite"),
      })
    : null;
  const candidateKeychainManager = nativeStorage
    ? new NativeKeychainManager()
    : null;
  const nativeKeychain = candidateKeychainManager?.probeAvailable() ?? false;
  const keychainManager = nativeKeychain ? candidateKeychainManager : null;

  const bridgeConfig: ElectrobunNativeBridgeConfig = {
    nativeKeychain,
    nativeStorage,
    token,
  };

  const handleRequest = createNativeBridgeHandler({
    authPolicy: {
      allowedHost: options.allowedHost,
      allowedOrigin: options.allowedOrigin,
      token,
    },
    blobManager,
    keychainManager,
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
  };
}
