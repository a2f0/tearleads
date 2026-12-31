import type { CoreWasmTransport } from "@tearleads/core";
import type {
  EngineDomainMethods,
  EngineSliceId,
  EngineSliceMethods,
  EngineSliceParamsMap,
  EngineSliceRevisionEntry,
  EngineSliceSnapshot,
  EngineSliceStateMap,
  EngineSliceView,
  EngineWasmSyncMethods,
  EngineWasmSyncStatus,
} from "@tearleads/core/engine-wasm";
import type {
  CoLocatedRustEngineCommand,
  CoLocatedRustWorkerPushHandlers,
} from "../sqlite/engine-worker/protocol/coLocatedRustCommandTypes";
import type { CoLocatedRustEngineResultPayload } from "../sqlite/engine-worker/protocol/coLocatedRustEngineProtocol";
import type { EngineHttpMetricEvent } from "../sqlite/engine-worker/sync/coLocatedRustSyncHttp";

export type {
  EngineHttpMetricEvent,
  EngineSliceId,
  EngineSliceParamsMap,
  EngineSliceRevisionEntry,
  EngineSliceSnapshot,
  EngineSliceStateMap,
  EngineSliceView,
  EngineWasmSyncStatus,
};

/**
 * Coarse domain, sync, and ViewModel slice command union shared across Web
 * Dedicated Worker, Electrobun native, Capacitor native, and CLI hosts.
 */
export type EngineClientCommand = CoLocatedRustEngineCommand;

/** Typed command result union returned by {@link EngineClient.dispatch}. */
export type EngineClientCommandResult = CoLocatedRustEngineResultPayload;

/** Push callbacks delivered by an {@link EngineTransport}. */
export type EngineTransportPushHandlers = CoLocatedRustWorkerPushHandlers;

/**
 * Structural host interface accepted by {@link createDirectEngineTransport}.
 * Satisfied by both `NativeEngineHost` (`@tearleads/core/native`) and
 * `EngineWasmHost` (`@tearleads/core/engine-wasm`).
 */
export interface DirectEngineHost
  extends EngineDomainMethods,
    EngineSliceMethods,
    EngineWasmSyncMethods {
  protoTransport?(): CoreWasmTransport;
  close?(): void;
  dispose?(): void;
}

/**
 * Host-agnostic command and push transport backing {@link EngineClient}.
 * Web hosts wrap `CoLocatedRustEngineCoordinator`; native/CLI/test hosts wrap
 * `NativeEngineHost` or `EngineWasmHost` directly.
 */
export interface EngineTransport {
  execute(command: EngineClientCommand): Promise<EngineClientCommandResult>;
  subscribePushEvents?(handlers: EngineTransportPushHandlers): () => void;
  deleteDatabase?(): Promise<void>;
  isClosed?(): boolean;
  close?(): Promise<void> | void;
  terminateNow?(): void;
}

/**
 * Host-agnostic reactive Rust engine client providing `useSyncExternalStore`-
 * compatible ViewModel slice subscriptions and typed command dispatch.
 */
export interface EngineClient {
  getSnapshot<K extends EngineSliceId>(
    slice: K,
    params?: EngineSliceParamsMap[K],
  ): EngineSliceView<K>;
  subscribe<K extends EngineSliceId>(
    slice: K,
    listener: () => void,
    params?: EngineSliceParamsMap[K],
  ): () => void;
  refreshSlice<K extends EngineSliceId>(
    slice: K,
    params?: EngineSliceParamsMap[K],
  ): Promise<EngineSliceSnapshot<K>>;
  dispatch(command: EngineClientCommand): Promise<EngineClientCommandResult>;
  getRevisions(): Promise<ReadonlyArray<EngineSliceRevisionEntry>>;
  /**
   * Another engine serves this client from now on. Whatever the one before held
   * in memory has to be given to it again. Hosts with one engine never call it.
   */
  onEngineRestart?(listener: () => void): () => void;
  onHttpMetric?(listener: (event: EngineHttpMetricEvent) => void): () => void;
  /**
   * The API refused a request because the named organization's billing blocks
   * sync. Every refusal is reported, so the same organization comes up again
   * each time the engine retries.
   */
  onPaymentRequired?(listener: (organizationId: string) => void): () => void;
  /**
   * Fires when local verified organization policy history advances (from
   * foreground parallel verification or background policy warming) without
   * forcing unrelated `"org-manager"` ViewModel slice reloads.
   */
  onPolicyHistoryUpdated?(listener: () => void): () => void;
  /**
   * Fires after each batch of canonical slice invalidations is processed,
   * without forcing a `getSliceSnapshot` read for callers that only need a
   * refresh signal.
   */
  onSlicesInvalidated?(
    listener: (slices: ReadonlyArray<EngineSliceId>) => void,
  ): () => void;
  onSyncStatus(listener: (status: EngineWasmSyncStatus) => void): () => void;
  onSyncError(listener: (message: string) => void): () => void;
  onSyncTrace?(listener: (message: string) => void): () => void;
  deleteDatabase?(): Promise<void>;
  close(): Promise<void>;
  terminateNow?(): void;
}
