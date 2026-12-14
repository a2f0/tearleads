import {
  DOCUMENTS_APP_KIND,
  type EngineClient,
  getRuntimePeerSeed,
} from "@tearleads/client-sdk";
import {
  type DatabasePersistenceMode,
  type SQLiteRuntime,
  type WipeOpfsStorageResult,
  wipeOpfsStorage,
} from "@tearleads/client-sdk/sqlite";
import { type MutableRefObject, useMemo, useRef } from "react";
import { unknownErrorMessage } from "../../utils/unknownErrorMessage";
import { sqliteDbNameForSigningFingerprint } from "../db/sqliteDbName";
import {
  clearWorkerStorageWipePending,
  isWorkerStorageWipePending,
} from "../device-reset/deviceReset";
import type { LocalKeyringFactory } from "../local-keyring/localKeyringLockSupport";
import type { SystemBootstrapStatus } from "../system-bootstrap/systemBootstrapMachine";
import type { AppRuntimeEngineKeyResolver } from "./appRuntimeEngineKeys";
import type { AppRuntimeEvent, AppRuntimeState } from "./appRuntimeMachine";
import type { EngineHostContextValue } from "./EngineProvider";
import { scopeKeyForIdentity } from "./engineProviderTeardown";

const STORAGE_WIPE_ROUNDTRIP_TIMEOUT_MS = 15_000;

export type AsyncRuntimeStep = (
  client: EngineClient,
  signal: AbortSignal,
) => Promise<void>;

export interface BridgeDynamicRefs {
  readonly bootstrapSystem: MutableRefObject<AsyncRuntimeStep | undefined>;
  readonly clearNativeCache: MutableRefObject<
    (() => Promise<void>) | undefined
  >;
  readonly createSQLiteRuntime: MutableRefObject<
    (() => SQLiteRuntime) | undefined
  >;
  readonly engineHost: MutableRefObject<EngineHostContextValue | null>;
  readonly keyResolver: MutableRefObject<AppRuntimeEngineKeyResolver>;
  readonly localIdentityNamespace: MutableRefObject<string | null>;
  readonly log: MutableRefObject<((message: string) => void) | undefined>;
  readonly logError: MutableRefObject<
    (message: string | Error, cause?: unknown) => void
  >;
  readonly peerSeedOwner: MutableRefObject<object>;
  readonly persistence: MutableRefObject<DatabasePersistenceMode>;
  readonly restoreSession: MutableRefObject<AsyncRuntimeStep | undefined>;
  readonly signingFingerprint: MutableRefObject<string | null>;
  readonly wipeOpfs: MutableRefObject<
    (() => Promise<WipeOpfsStorageResult>) | undefined
  >;
}

export interface UseAppRuntimeEngineBridgeInput {
  readonly bootstrapSystem?: AsyncRuntimeStep | undefined;
  readonly clearNativeCache?: (() => Promise<void>) | undefined;
  readonly createLocalKeyring: LocalKeyringFactory | undefined;
  readonly createSQLiteRuntime?: (() => SQLiteRuntime) | undefined;
  readonly engineHost: EngineHostContextValue | null;
  readonly isLocked: boolean;
  readonly localIdentityNamespace: string | null;
  readonly log?: ((message: string) => void) | undefined;
  readonly logError: (message: string | Error, cause?: unknown) => void;
  readonly mode: "legacy" | "rust-engine";
  readonly onStateChange?: ((state: AppRuntimeState) => void) | undefined;
  readonly persistence: DatabasePersistenceMode;
  readonly restoreSession?: AsyncRuntimeStep | undefined;
  readonly sessionRestoreSettled: boolean;
  readonly signingFingerprint: string | null;
  readonly systemBootstrapError: unknown;
  readonly systemBootstrapStatus: SystemBootstrapStatus;
  readonly wipeOpfs?: (() => Promise<WipeOpfsStorageResult>) | undefined;
}

function useLatestRef<T>(value: T): MutableRefObject<T> {
  const ref = useRef(value);
  ref.current = value;
  return ref;
}

export function useBridgeDynamicRefs(
  input: UseAppRuntimeEngineBridgeInput,
  keyResolver: AppRuntimeEngineKeyResolver,
): BridgeDynamicRefs {
  const peerSeedOwner = useRef<object>({});
  const bootstrapSystem = useLatestRef(input.bootstrapSystem);
  const clearNativeCache = useLatestRef(input.clearNativeCache);
  const createSQLiteRuntime = useLatestRef(input.createSQLiteRuntime);
  const engineHost = useLatestRef(input.engineHost);
  const keyResolverRef = useLatestRef(keyResolver);
  const localIdentityNamespace = useLatestRef(input.localIdentityNamespace);
  const log = useLatestRef(input.log);
  const logError = useLatestRef(input.logError);
  const persistence = useLatestRef(input.persistence);
  const restoreSession = useLatestRef(input.restoreSession);
  const signingFingerprint = useLatestRef(input.signingFingerprint);
  const wipeOpfs = useLatestRef(input.wipeOpfs);
  return useMemo(
    () => ({
      bootstrapSystem,
      clearNativeCache,
      createSQLiteRuntime,
      engineHost,
      keyResolver: keyResolverRef,
      localIdentityNamespace,
      log,
      logError,
      peerSeedOwner,
      persistence,
      restoreSession,
      signingFingerprint,
      wipeOpfs,
    }),
    [
      bootstrapSystem,
      clearNativeCache,
      createSQLiteRuntime,
      engineHost,
      keyResolverRef,
      localIdentityNamespace,
      log,
      logError,
      persistence,
      restoreSession,
      signingFingerprint,
      wipeOpfs,
    ],
  );
}

export function peerSeedScopeForNamespace(namespace: string | null): string {
  return namespace ? `${DOCUMENTS_APP_KIND}:${namespace}` : DOCUMENTS_APP_KIND;
}

async function runWorkerStorageWipeWithTimeout(
  runtime: SQLiteRuntime,
): Promise<void> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      runtime.client.wipeStorage(),
      new Promise<never>((_resolve, reject) => {
        timeoutId = setTimeout(() => {
          reject(
            new Error(
              `Rust engine device reset storage wipe timed out after ${STORAGE_WIPE_ROUNDTRIP_TIMEOUT_MS}ms.`,
            ),
          );
        }, STORAGE_WIPE_ROUNDTRIP_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timeoutId);
  }
}

async function finishRustEngineDeviceResetStorageWipe(
  refs: BridgeDynamicRefs,
  persistence: DatabasePersistenceMode,
): Promise<void> {
  const wipeOpfs = refs.wipeOpfs.current ?? wipeOpfsStorage;
  const clearNativeCache = refs.clearNativeCache.current;
  if (clearNativeCache) {
    // Native desktop (Electrobun) and mobile (Capacitor) hosts store SQLite,
    // blobs, and Rust engine vaults outside WebView OPFS. Always wipe the
    // native storage backend first and only clear the pending flag after both
    // native storage and any stray WebView OPFS state have been wiped.
    await clearNativeCache();
    try {
      await wipeOpfs();
    } catch {
      // Best-effort cleanup of any stray WebView OPFS files on native hosts.
    }
    clearWorkerStorageWipePending();
    refs.log.current?.("Wiped storage for the device reset");
    return;
  }
  const opfsResult = await wipeOpfs();
  if (opfsResult === "wiped") {
    clearWorkerStorageWipePending();
    refs.log.current?.("Wiped storage for the device reset");
    return;
  }
  if (persistence === "memory") {
    clearWorkerStorageWipePending();
    return;
  }
  const runtimeFactory = refs.createSQLiteRuntime.current;
  if (runtimeFactory) {
    const runtime = runtimeFactory();
    try {
      await runWorkerStorageWipeWithTimeout(runtime);
    } finally {
      runtime.terminateNow();
    }
    clearWorkerStorageWipePending();
    refs.log.current?.("Wiped storage for the device reset");
    return;
  }
  throw new Error(
    "Unable to wipe worker storage for the pending device reset.",
  );
}

async function openEngineForGeneration(params: {
  readonly dispatch: (event: AppRuntimeEvent) => void;
  readonly fingerprint: string;
  readonly generation: number;
  readonly host: EngineHostContextValue;
  readonly isCurrent: () => boolean;
  readonly refs: BridgeDynamicRefs;
}): Promise<void> {
  const { dispatch, fingerprint, generation, host, isCurrent, refs } = params;
  const dbName = sqliteDbNameForSigningFingerprint(fingerprint);
  const namespace = refs.localIdentityNamespace.current;
  const scopeKey = scopeKeyForIdentity(namespace, fingerprint);
  const activePersistence = refs.persistence.current;
  const backend =
    activePersistence === "memory" ? "in-memory" : "persistent OPFS";
  refs.log.current?.(`Initializing database: ${dbName} (${backend})`);
  let blobKey: Uint8Array | null = null;
  try {
    if (isWorkerStorageWipePending()) {
      await finishRustEngineDeviceResetStorageWipe(refs, activePersistence);
      if (!isCurrent()) {
        return;
      }
    }
    const runtimePeerSeed = await getRuntimePeerSeed(
      peerSeedScopeForNamespace(namespace),
      refs.peerSeedOwner.current,
    );
    if (!isCurrent()) {
      return;
    }
    const keys = await refs.keyResolver.current.resolve({
      persistence: activePersistence,
      scopeKey,
    });
    blobKey = keys.blobKey;
    if (!isCurrent()) {
      return;
    }
    await host.open({
      blobKey,
      dbName,
      key: keys.key,
      persistence: activePersistence,
      runtimePeerSeed,
      scopeKey,
    });
    if (isCurrent()) {
      dispatch({ generation, type: "engine-opened" });
    }
  } catch (error: unknown) {
    if (!isCurrent()) {
      return;
    }
    refs.logError.current("Failed to open Rust engine", error);
    dispatch({
      error: unknownErrorMessage(error),
      generation,
      type: "engine-open-failed",
    });
  } finally {
    blobKey?.fill(0);
  }
}

function runCustomStepForGeneration(params: {
  readonly client: EngineClient;
  readonly dispatch: (event: AppRuntimeEvent) => void;
  readonly failureLog: string;
  readonly failureType: "bootstrap-failed" | "session-restore-failed";
  readonly generation: number;
  readonly isCurrent: () => boolean;
  readonly logError: (message: string | Error, cause?: unknown) => void;
  readonly signal: AbortSignal;
  readonly step: AsyncRuntimeStep;
  readonly successType: "bootstrap-completed" | "session-restored";
}): void {
  const {
    client,
    dispatch,
    failureLog,
    failureType,
    generation,
    isCurrent,
    logError,
    signal,
    step,
    successType,
  } = params;
  void step(client, signal).then(
    () => {
      if (isCurrent()) {
        dispatch({ generation, type: successType });
      }
    },
    (error: unknown) => {
      if (!isCurrent()) {
        return;
      }
      logError(failureLog, error);
      dispatch({
        error: unknownErrorMessage(error),
        generation,
        type: failureType,
      });
    },
  );
}

export function startOpeningEnginePhase(params: {
  readonly dispatch: (event: AppRuntimeEvent) => void;
  readonly generation: number;
  readonly isCurrent: () => boolean;
  readonly refs: BridgeDynamicRefs;
}): boolean {
  const { dispatch, generation, isCurrent, refs } = params;
  const fingerprint = refs.signingFingerprint.current;
  if (!fingerprint) {
    dispatch({ type: "identity-cleared" });
    return false;
  }
  const host = refs.engineHost.current;
  if (!host?.available) {
    dispatch({
      error: "Rust engine client is unavailable in this host configuration.",
      generation,
      type: "engine-open-failed",
    });
    return false;
  }
  void openEngineForGeneration({
    dispatch,
    fingerprint,
    generation,
    host,
    isCurrent,
    refs,
  });
  return true;
}

export function startCustomPhaseEffect(params: {
  readonly client: EngineClient;
  readonly dispatch: (event: AppRuntimeEvent) => void;
  readonly generation: number;
  readonly isCurrent: () => boolean;
  readonly refs: BridgeDynamicRefs;
  readonly signal: AbortSignal;
  readonly status: "bootstrapping" | "restoring_session";
}): boolean {
  const { client, dispatch, generation, isCurrent, refs, signal, status } =
    params;
  const step =
    status === "restoring_session"
      ? refs.restoreSession.current
      : refs.bootstrapSystem.current;
  if (!step) {
    return false;
  }
  runCustomStepForGeneration({
    client,
    dispatch,
    failureLog:
      status === "restoring_session"
        ? "Failed to restore runtime session"
        : "Failed to bootstrap Rust engine",
    failureType:
      status === "restoring_session"
        ? "session-restore-failed"
        : "bootstrap-failed",
    generation,
    isCurrent,
    logError: refs.logError.current,
    signal,
    step,
    successType:
      status === "restoring_session"
        ? "session-restored"
        : "bootstrap-completed",
  });
  return true;
}
