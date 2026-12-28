import { existsSync, lstatSync, readdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  createNativeKeychainBackend,
  isNativeLibraryAvailable,
  type NativeEngineHost,
  type NativeKeychainBackend,
  NativeKeychainError,
  nativeLibraryFileName,
  openNativeMemoryEngine,
  resolveNativeLibraryPath,
  setNativeLibraryPath,
} from "@tearleads/core/native";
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
import {
  ELECTROBUN_MANIFEST_DIR_NAME,
  NativeManifestManager,
} from "../nativeManifestManager";
import { SaveFileStreamManager } from "../saveFileStreamManager";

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
  readonly openNativeMemoryEngine?:
    | (() => Pick<NativeEngineHost, "close">)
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
  readonly openNativeMemoryEngine: () => Pick<NativeEngineHost, "close">;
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

function verifyNativeEngineLoads(deps: CoreNativeHostDeps): void {
  if (!deps.isNativeLibraryAvailable()) {
    throw new Error(
      `Native Tearleads Rust library not found at ${deps.resolveNativeLibraryPath()}.`,
    );
  }
  const probe = deps.openNativeMemoryEngine();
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
  readonly platform: NodeJS.Platform;
  readonly service: string;
}): boolean {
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
  nativeKeystore: boolean,
  paths: {
    readonly engineDir: string;
    readonly keystoreModeFile: string;
    readonly keystoreStateFile: string;
    readonly legacyBlobsDir: string;
    readonly legacySqliteDir: string;
    readonly manifestDir: string;
  },
  keystoreOptions: {
    readonly aead?: NativeKeystoreAead | undefined;
    readonly keychain: NativeKeychainBackend;
    readonly service: string;
  },
): {
  readonly engineManager: NativeEngineManager;
  readonly keystoreManager: NativeKeystoreManager | null;
  readonly manifestManager: NativeManifestManager | null;
  readonly wipeAuxiliaryStorage: () => Promise<void>;
} {
  const keystoreManager = nativeKeystore
    ? new NativeKeystoreManager({
        aead: keystoreOptions.aead,
        keychain: keystoreOptions.keychain,
        service: keystoreOptions.service,
        stateFilePath: paths.keystoreStateFile,
      })
    : null;
  const manifestManager = nativeKeystore
    ? new NativeManifestManager({
        manifestDir: paths.manifestDir,
      })
    : null;
  const wipeAuxiliaryStorage = async () => {
    await Promise.all([
      rm(paths.legacySqliteDir, { force: true, recursive: true }),
      rm(paths.legacyBlobsDir, { force: true, recursive: true }),
      rm(paths.keystoreModeFile, { force: true }),
      ...(manifestManager
        ? []
        : [rm(paths.manifestDir, { force: true, recursive: true })]),
    ]);
  };
  const engineManager = new NativeEngineManager({
    engineDir: paths.engineDir,
    onWipeSiblingStorage: async () => {
      await manifestManager?.wipeAll();
      await keystoreManager?.wipeAll();
      await wipeAuxiliaryStorage();
    },
  });
  return {
    engineManager,
    keystoreManager,
    manifestManager,
    wipeAuxiliaryStorage,
  };
}

/**
 * Greenfield desktop storage host: boots Electrobun unconditionally onto the
 * native Rust Tearleads engine (`libtearleads_native`: SQLite3MultipleCiphers,
 * HMAC-named disk blobs, Loro CRDTs, FTS5, and ViewModels) and OS Keychain /
 * Credential Manager wrapping keys under `Utils.paths.userData`. Any native
 * library load failure aborts startup instead of falling back to WebView OPFS.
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
    openNativeMemoryEngine:
      overrides.openNativeMemoryEngine ?? openNativeMemoryEngine,
    resolveNativeLibraryPath:
      overrides.resolveNativeLibraryPath ?? resolveNativeLibraryPath,
    setNativeLibraryPath:
      overrides.setNativeLibraryPath ?? setNativeLibraryPath,
  };
}

const NATIVE_MANIFEST_FILE_PATTERN = /^[0-9a-f]{64}\.json$/u;

function hasExistingNativeManifests(manifestDir: string): boolean {
  try {
    const stat = lstatSync(manifestDir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      return false;
    }
  } catch {
    return false;
  }
  try {
    return readdirSync(manifestDir).some((entry) =>
      NATIVE_MANIFEST_FILE_PATTERN.test(entry),
    );
  } catch {
    return true;
  }
}

function resolveNativeHostPaths(
  userDataDir: string,
  checkExists: typeof existsSync,
) {
  const engineDir = join(userDataDir, "native-engine");
  const manifestDir = join(userDataDir, ELECTROBUN_MANIFEST_DIR_NAME);
  const legacySqliteDir = join(userDataDir, "native-sqlite");
  const legacyBlobsDir = join(userDataDir, "native-blobs");
  const keystoreStateFile = join(userDataDir, ELECTROBUN_KEYSTORE_STATE_FILE);
  const keystoreModeFile = join(userDataDir, ELECTROBUN_KEYSTORE_MODE_FILE);
  const hasExistingKeystoreMarker =
    checkExists(keystoreStateFile) || hasExistingNativeManifests(manifestDir);
  return {
    engineDir,
    hasExistingKeystoreMarker,
    keystoreModeFile,
    keystoreStateFile,
    legacyBlobsDir,
    legacySqliteDir,
    manifestDir,
  };
}

export function createElectrobunNativeHost(
  options: {
    readonly allowedHost: string;
    readonly allowedOrigin: string;
    readonly downloadsDir?: string | undefined;
    readonly keychainService?: string | undefined;
    readonly onRevealDownload?: ((path: string) => void) | undefined;
    readonly packageDir: string | undefined;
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
  verifyNativeEngineLoads(coreDeps);

  const paths = resolveNativeHostPaths(
    options.userDataDir,
    coreDeps.existsSync,
  );
  const nativeKeystore = resolveNativeKeystoreEnabled({
    hasExistingKeystoreMarker: paths.hasExistingKeystoreMarker,
    keychain,
    modeFilePath: paths.keystoreModeFile,
    platform,
    service: keychainService,
  });

  const token = createNativeBridgeToken();
  const {
    engineManager,
    keystoreManager,
    manifestManager,
    wipeAuxiliaryStorage,
  } = createNativeStorageManagers(nativeKeystore, paths, {
    aead: overrides.keychainAead,
    keychain,
    service: keychainService,
  });

  const bridgeConfig: ElectrobunNativeBridgeConfig = {
    nativeKeystore,
    nativeStorage: true,
    token,
  };
  const preloadScript = createNativeBridgePreloadScript(
    bridgeConfig,
    options.allowedOrigin,
  );
  const saveFileStreamManager = options.downloadsDir
    ? new SaveFileStreamManager({
        downloadsDir: options.downloadsDir,
        onRevealDownload: options.onRevealDownload,
      })
    : null;
  // Reclaim any crash-leftover `.part` files from prior sessions in the background.
  void saveFileStreamManager?.sweepOrphans().catch(() => undefined);
  const handleRequest = createNativeBridgeHandler({
    authPolicy: {
      allowedHost: options.allowedHost,
      allowedOrigin: options.allowedOrigin,
      token,
    },
    engineManager,
    keystoreManager,
    manifestManager,
    onStorageWipe: wipeAuxiliaryStorage,
    saveFileStreamManager,
  });

  return {
    bridgeConfig,
    async close() {
      await saveFileStreamManager?.close();
      engineManager.closeAll();
    },
    closeSync() {
      saveFileStreamManager?.closeSync();
      engineManager.closeAll();
    },
    handleRequest,
    preloadScript,
  };
}
