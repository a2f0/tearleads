import type { CoreAsyncTransport, CoreWasmTransport } from "@tearleads/core";
import type {
  EngineDomainMethods,
  EngineSliceId,
  EngineSliceMethods,
  EngineSliceParamsMap,
  EngineSliceSnapshot,
  EngineWasmSyncMethods,
  EngineWasmSyncStatus,
} from "@tearleads/core/engine-wasm";
import type { CoLocatedRustSyncEffectRunner } from "../coLocatedRustSyncRunner";
import {
  dropSignedOutWork,
  type SyncOrAsyncMethods,
} from "./coLocatedRustAsyncSyncDispatch";

interface DispatchEngineSliceMethods {
  listSliceRevisions():
    | ReturnType<EngineSliceMethods["listSliceRevisions"]>
    | Promise<ReturnType<EngineSliceMethods["listSliceRevisions"]>>;
  getSliceSnapshot<K extends EngineSliceId>(
    slice: K,
    params?: EngineSliceParamsMap[K],
  ): EngineSliceSnapshot<K> | Promise<EngineSliceSnapshot<K>>;
}

/**
 * Engine host accepted by the canonical async command dispatchers.
 * Satisfied directly by both synchronous `DirectEngineHost` instances and
 * `AsyncEngineHost` instances with zero runtime wrapper allocation.
 */
export type DispatchEngineHost = SyncOrAsyncMethods<EngineDomainMethods> &
  DispatchEngineSliceMethods &
  SyncOrAsyncMethods<EngineWasmSyncMethods> & {
    protoTransport?(): CoreWasmTransport | CoreAsyncTransport;
  };

/**
 * What a command dispatcher asks of the sync effect runner. The runner is in
 * the same thread for a remote or direct host, and in the engine worker for
 * the browser, where the worker does this work itself.
 */
export interface EngineDispatchSync {
  /** Steps sync after a local write, when sync is running. Never rejects. */
  kickAfterWrite(): Promise<void>;
  /** Runs the effects of a status that a command returned. */
  applyStatus(status: EngineWasmSyncStatus): void;
  /** Forgets the signed-out session and aborts the requests sent under it. */
  dropSignedOutWork(): void;
}

/**
 * Edits a folder's name, icon, or primary document, and then steps sync. A
 * refused edit steps it too: if the stored name does not open, the engine has
 * asked for the sync that repairs it. A step reports its own errors, so the
 * error of the edit is the one that is thrown.
 */
export async function editFolderThenKickAfterWrite<T>(
  kickAfterWrite: EngineDispatchSync["kickAfterWrite"],
  edit: () => Promise<T> | T,
): Promise<T> {
  try {
    return await edit();
  } finally {
    await kickAfterWrite();
  }
}

/**
 * Hooks allowing a remote transport backed by the in-process Rust
 * `NativeSyncDriver` (`nativeSyncTransport`) to trigger `syncStep()` after
 * local writes without instantiating the JS `CoLocatedRustSyncEffectRunner`.
 */
export interface NativeSyncDispatchHooks {
  readonly isSyncActive: () => boolean;
  readonly onSyncError: (message: string) => void;
  readonly onSyncStatus: (status: EngineWasmSyncStatus) => void;
}

async function runKickAfterWrite(
  engine: Pick<DispatchEngineHost, "syncStep">,
  isActive: () => boolean,
  onStatus: (status: EngineWasmSyncStatus) => void,
  onError: (error: unknown) => void,
  isClosed?: () => boolean,
): Promise<void> {
  if (!isActive() || isClosed?.()) {
    return;
  }
  try {
    const status = await engine.syncStep();
    if (!isClosed?.()) {
      onStatus(status);
    }
  } catch (error: unknown) {
    if (!isClosed?.()) {
      onError(error);
    }
  }
}

/** {@link EngineDispatchSync} over a runner in this thread. */
export function createRunnerDispatchSync(
  engine: Pick<DispatchEngineHost, "syncStep">,
  syncRunner: CoLocatedRustSyncEffectRunner | undefined,
  isClosed?: () => boolean,
  nativeSync?: NativeSyncDispatchHooks,
): EngineDispatchSync {
  return {
    applyStatus(status) {
      if (!isClosed?.()) {
        syncRunner?.applyStatus(status);
      }
    },
    dropSignedOutWork() {
      dropSignedOutWork(syncRunner);
    },
    kickAfterWrite() {
      if (syncRunner) {
        return runKickAfterWrite(
          engine,
          () => syncRunner.isSyncActive(),
          (status) => syncRunner.applyStatus(status),
          (error) => syncRunner.reportError(error),
          isClosed,
        );
      }
      if (nativeSync) {
        return runKickAfterWrite(
          engine,
          nativeSync.isSyncActive,
          nativeSync.onSyncStatus,
          (error) => {
            const message =
              error instanceof Error && error.message.length > 0
                ? error.message
                : String(error);
            nativeSync.onSyncError(message);
          },
          isClosed,
        );
      }
      return Promise.resolve();
    },
  };
}
