import type { EngineWasmSyncStatus } from "@tearleads/core/engine-wasm";
import type { CoLocatedRustPushEventHub } from "../sqlite/engine-worker/coLocatedRustPushHub";
import {
  CoLocatedRustSyncEffectRunner,
  type CoLocatedRustSyncEngine,
  type CoLocatedSyncNetworkOptions,
} from "../sqlite/engine-worker/coLocatedRustSyncRunner";
import type { EngineClientCommandResult } from "./engineClientTypes";

export interface EngineInvalidationBatcher {
  pendingSlices: Set<string> | null;
}

export function createTransportSyncRunner(
  host: CoLocatedRustSyncEngine,
  syncNetwork: CoLocatedSyncNetworkOptions,
  pushHub: CoLocatedRustPushEventHub,
  batcher: EngineInvalidationBatcher,
  runSerializedSync: (fn: () => Promise<unknown> | unknown) => Promise<void>,
): CoLocatedRustSyncEffectRunner {
  return new CoLocatedRustSyncEffectRunner(
    {
      runSerializedSyncCallback: (fn) => runSerializedSync(() => fn(host)),
    },
    {
      ...syncNetwork,
      onHttpMetric: (event) => {
        syncNetwork.onHttpMetric?.(event);
        pushHub.emitHttpMetric(event);
      },
      onInvalidateSlices: (sliceKeys) => {
        syncNetwork.onInvalidateSlices?.(sliceKeys);
        if (batcher.pendingSlices !== null) {
          for (const key of sliceKeys) {
            batcher.pendingSlices.add(key);
          }
          return;
        }
        pushHub.emitInvalidation(sliceKeys);
      },
      onPaymentRequired: (organizationId) => {
        syncNetwork.onPaymentRequired?.(organizationId);
        pushHub.emitPaymentRequired(organizationId);
      },
      onSyncError: (error) => {
        syncNetwork.onSyncError?.(error);
        pushHub.emitSyncError(error.message);
      },
      onSyncStatus: (status: EngineWasmSyncStatus) => {
        syncNetwork.onSyncStatus?.(status);
        pushHub.emitSyncStatus(status);
      },
      onSyncTrace: (message) => {
        syncNetwork.onSyncTrace?.(message);
        pushHub.emitSyncTrace(message);
      },
    },
  );
}

export function createSerializedSyncQueueRunner(
  getQueue: () => Promise<void>,
  setQueue: (next: Promise<void>) => void,
  isClosed: () => boolean,
  pushHub: CoLocatedRustPushEventHub,
  onSyncError: ((error: Error) => void) | undefined,
): (fn: () => Promise<unknown> | unknown) => Promise<void> {
  return (fn) => {
    const next = getQueue()
      .then(async () => {
        if (isClosed()) {
          return;
        }
        try {
          await fn();
        } catch (error: unknown) {
          const err = error instanceof Error ? error : new Error(String(error));
          try {
            onSyncError?.(err);
          } catch {
            // Host sync error callbacks must never poison the serialized queue.
          }
          pushHub.emitSyncError(err.message);
        }
      })
      .catch(() => {
        // Never leak unhandled rejections from fire-and-forget sync callbacks.
      });
    setQueue(next);
    return next;
  };
}

export function createOptionalTransportSyncRunner(
  engine: CoLocatedRustSyncEngine,
  syncNetwork: CoLocatedSyncNetworkOptions | undefined,
  pushHub: CoLocatedRustPushEventHub,
  batcher: EngineInvalidationBatcher,
  getQueue: () => Promise<void>,
  setQueue: (next: Promise<void>) => void,
  isClosed: () => boolean,
): CoLocatedRustSyncEffectRunner | undefined {
  if (!syncNetwork) return undefined;
  return createTransportSyncRunner(
    engine,
    syncNetwork,
    pushHub,
    batcher,
    createSerializedSyncQueueRunner(
      getQueue,
      setQueue,
      isClosed,
      pushHub,
      syncNetwork.onSyncError,
    ),
  );
}

export function extractCommandSyncStatus(
  result: EngineClientCommandResult,
): EngineWasmSyncStatus | null {
  if (result.kind === "syncStatus") return result.status;
  if (
    (result.kind === "containerDeleted" ||
      result.kind === "containerPurged" ||
      result.kind === "documentPurged") &&
    result.result.mode === "remote"
  ) {
    return result.result.syncStatus;
  }
  return null;
}
