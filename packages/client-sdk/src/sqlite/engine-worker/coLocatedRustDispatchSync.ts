import type {
  AsyncEngineHost,
  EngineWasmSyncStatus,
} from "@tearleads/core/engine-wasm";
import { dropSignedOutWork } from "./coLocatedRustSyncDispatch";
import type { CoLocatedRustSyncEffectRunner } from "./coLocatedRustSyncRunner";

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

/** `editFolderThenKickSync` for a host that answers later. */
export async function editFolderThenKickAfterWrite<T>(
  kickAfterWrite: EngineDispatchSync["kickAfterWrite"],
  edit: () => Promise<T>,
): Promise<T> {
  try {
    return await edit();
  } finally {
    await kickAfterWrite();
  }
}

/** {@link EngineDispatchSync} over a runner in this thread. */
export function createRunnerDispatchSync(
  engine: AsyncEngineHost,
  syncRunner: CoLocatedRustSyncEffectRunner | undefined,
  isClosed?: () => boolean,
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
    async kickAfterWrite() {
      if (!syncRunner?.isSyncActive() || isClosed?.()) {
        return;
      }
      try {
        const status = await engine.syncStep();
        if (!isClosed?.()) {
          syncRunner.applyStatus(status);
        }
      } catch (error: unknown) {
        if (!isClosed?.()) {
          syncRunner.reportError(error);
        }
      }
    },
  };
}
