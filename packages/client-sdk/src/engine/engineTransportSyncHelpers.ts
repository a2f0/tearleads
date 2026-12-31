import {
  decodeEngineSyncStatusProto,
  type EngineWasmSyncStatus,
} from "@tearleads/core/engine-wasm";
import { base64ToBytes } from "@tearleads/encoding";
import type { CoLocatedRustPushEventHub } from "../sqlite/engine-worker/coLocatedRustPushHub";
import {
  CoLocatedRustSyncEffectRunner,
  type CoLocatedRustSyncEngine,
  type CoLocatedSyncNetworkOptions,
} from "../sqlite/engine-worker/coLocatedRustSyncRunner";
import type { NativeSyncDispatchHooks } from "../sqlite/engine-worker/dispatch/coLocatedRustDispatchSync";
import { isNativeLockPoisonedError } from "../sqlite/engine-worker/loro-lifetime/loroHostLifetime";
import type { EngineHttpMetricEvent } from "../sqlite/engine-worker/sync/coLocatedRustSyncHttp";
import type {
  EngineClientCommand,
  EngineClientCommandResult,
} from "./engineClientTypes";

/**
 * Validates an optional host-configured `transparencyTrustManifestJson`
 * string at transport construction time. Returns `undefined` when omitted, and
 * fails closed if a non-undefined value is empty/whitespace.
 */
export function normalizeHostTransparencyTrustManifest(
  raw: string | undefined,
): string | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new Error(
      "Host transparencyTrustManifestJson must be a non-empty JSON string.",
    );
  }
  return trimmed;
}

/**
 * Pins a host-configured `transparencyTrustManifestJson` onto every outbound
 * `syncStart` command. Fails closed if a caller attempts to override the
 * host-pinned manifest with a different or empty value.
 */
export function applyHostTransparencyTrustManifest(
  command: EngineClientCommand,
  hostManifestJson: string | undefined,
): EngineClientCommand {
  if (command.method !== "syncStart" || hostManifestJson === undefined) {
    return command;
  }
  const explicit = command.config.transparencyTrustManifestJson;
  if (explicit !== undefined && explicit.trim() !== hostManifestJson) {
    throw new Error(
      "syncStart transparencyTrustManifestJson cannot override host-pinned trust manifest.",
    );
  }
  if (explicit === hostManifestJson) {
    return command;
  }
  return {
    ...command,
    config: {
      ...command.config,
      transparencyTrustManifestJson: hostManifestJson,
    },
  };
}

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

/**
 * Push event emitted by the in-process Rust `NativeSyncDriver`
 * (`tearleads_native_engine_poll_events`).
 */
export type NativeSyncPushEvent =
  | {
      readonly sliceKeys: ReadonlyArray<string>;
      readonly type: "invalidateSlices";
    }
  | {
      readonly statusProtoBase64: string;
      readonly type: "syncStatus";
    }
  | {
      readonly organizationId: string;
      readonly type: "paymentRequired";
    }
  | {
      readonly event: EngineHttpMetricEvent;
      readonly type: "httpMetric";
    }
  | {
      readonly message: string;
      readonly type: "syncError";
    }
  | {
      readonly message: string;
      readonly type: "syncTrace";
    };

/**
 * Push-event subscription source for a remote engine whose sync effects run
 * natively in Rust (`NativeSyncDriver`) rather than via JS `syncNetwork`.
 */
export interface NativeSyncTransportSource {
  subscribe(listener: (event: NativeSyncPushEvent) => void): () => void;
}

function dispatchNativeSyncPushEvent(
  event: NativeSyncPushEvent,
  pushHub: CoLocatedRustPushEventHub,
  onLifecycleActiveChange: (active: boolean) => void,
  onPoisonedLock: (() => void) | undefined,
): void {
  switch (event.type) {
    case "invalidateSlices":
      if (event.sliceKeys.length > 0) {
        pushHub.emitInvalidation(event.sliceKeys);
      }
      return;
    case "syncStatus":
      try {
        const bytes = base64ToBytes(event.statusProtoBase64);
        const decoded = decodeEngineSyncStatusProto(bytes);
        onLifecycleActiveChange(decoded.lifecycle === "active");
        pushHub.emitSyncStatus(decoded);
      } catch (error: unknown) {
        const message =
          error instanceof Error ? error.message : "Invalid syncStatus proto.";
        pushHub.emitSyncError(
          `Failed to decode native syncStatus push event: ${message}`,
        );
      }
      return;
    case "paymentRequired":
      pushHub.emitPaymentRequired(event.organizationId);
      return;
    case "httpMetric":
      pushHub.emitHttpMetric(event.event);
      return;
    case "syncError":
      if (isNativeLockPoisonedError(event.message)) onPoisonedLock?.();
      pushHub.emitSyncError(event.message);
      return;
    case "syncTrace":
      pushHub.emitSyncTrace(event.message);
      return;
  }
}

export function createNativeSyncState(
  source: NativeSyncTransportSource | undefined,
  isClosed: () => boolean,
  pushHub: CoLocatedRustPushEventHub,
  onPoisonedLock: (() => void) | undefined,
): {
  readonly hooks: NativeSyncDispatchHooks | undefined;
  readonly markInactive: () => void;
  readonly unsubscribe: (() => void) | undefined;
} {
  if (!source) {
    return {
      hooks: undefined,
      markInactive: () => undefined,
      unsubscribe: undefined,
    };
  }
  let active = false;
  const unsubscribe = source.subscribe((event) => {
    if (!isClosed()) {
      dispatchNativeSyncPushEvent(
        event,
        pushHub,
        (next) => {
          active = next;
        },
        onPoisonedLock,
      );
    }
  });
  return {
    hooks: {
      isSyncActive: () => active,
      onSyncError: (message) => {
        if (isNativeLockPoisonedError(message)) onPoisonedLock?.();
        pushHub.emitSyncError(message);
      },
      onSyncStatus: (status) => {
        active = status.lifecycle === "active";
        pushHub.emitSyncStatus(status);
      },
    },
    markInactive: () => {
      active = false;
    },
    unsubscribe,
  };
}
