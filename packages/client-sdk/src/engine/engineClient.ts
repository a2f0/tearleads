import {
  buildEngineSliceSnapshotInput,
  createEngineSliceMapTable,
  ENGINE_SLICE_IDS,
  type EngineSliceId,
  type EngineSliceParamsMap,
  type EngineSliceRevisionEntry,
  type EngineSliceSnapshot,
  type EngineWasmSyncStatus,
  narrowEngineSliceSnapshot,
} from "@tearleads/core/engine-wasm";
import { dirtySlicesForRustCommand } from "../sqlite/engine-worker/coLocatedRustPushHub";
import {
  describeEngineError,
  emitTo,
  invokeListenerSafely,
} from "./engineClientListeners";
import {
  canonicalizeSliceKey,
  createInitialSliceMachineState,
  type EngineClientLifecycleState,
  type EngineSliceMachineEvent,
  type EngineSliceMachineState,
  INITIAL_ENGINE_CLIENT_LIFECYCLE_STATE,
  initialLoadingSliceView,
  normalizeInvalidatedSlices,
  transitionEngineClientLifecycle,
  transitionEngineSliceMachine,
} from "./engineClientMachine";
import type {
  EngineClient,
  EngineClientCommand,
  EngineClientCommandResult,
  EngineHttpMetricEvent,
  EngineSliceView,
  EngineTransport,
} from "./engineClientTypes";

const MAX_CACHED_UNSUBSCRIBED_ENTRIES = 256;

interface SliceCacheEntry<K extends EngineSliceId = EngineSliceId> {
  readonly key: string;
  readonly slice: K;
  readonly params: EngineSliceParamsMap[K] | undefined;
  readonly listeners: Set<() => void>;
  machine: EngineSliceMachineState<K>;
}

type SliceEntryBySlice = {
  readonly [K in EngineSliceId]: SliceCacheEntry<K>;
};

type SliceEntryMaps = {
  readonly [K in EngineSliceId]: Map<string, SliceCacheEntry<K>>;
};

function createSliceEntryMaps(): SliceEntryMaps {
  return createEngineSliceMapTable<SliceEntryBySlice>();
}

class EngineClientImpl implements EngineClient {
  private readonly bySlice: SliceEntryMaps = createSliceEntryMaps();
  private readonly accessOrder = new Map<string, EngineSliceId>();
  private readonly engineRestartListeners = new Set<() => void>();
  private readonly httpMetricListeners = new Set<
    (event: EngineHttpMetricEvent) => void
  >();
  private readonly paymentRequiredListeners = new Set<
    (organizationId: string) => void
  >();
  private readonly syncStatusListeners = new Set<
    (status: EngineWasmSyncStatus) => void
  >();
  private readonly syncErrorListeners = new Set<(message: string) => void>();
  private readonly syncTraceListeners = new Set<(message: string) => void>();
  private readonly unsubscribeTransportPush: (() => void) | null;
  private readonly hasTransportPush: boolean;
  private nextRequestId = 1;
  private lifecycle: EngineClientLifecycleState =
    INITIAL_ENGINE_CLIENT_LIFECYCLE_STATE;

  readonly deleteDatabase?: () => Promise<void>;

  constructor(private readonly transport: EngineTransport) {
    if (typeof transport.deleteDatabase === "function") {
      const deleteDb = transport.deleteDatabase.bind(transport);
      this.deleteDatabase = () => {
        if (this.lifecycle.status === "deleting") {
          return this.lifecycle.promise;
        }
        if (this.lifecycle.status !== "open") {
          return Promise.reject(new Error("EngineClient is closed."));
        }
        // Defer invocation to a microtask so BEGIN_DELETE is applied before
        // deleteDb() runs (handling synchronous throws cleanly).
        const pending = Promise.resolve().then(async () => {
          let deleteSucceeded = false;
          try {
            await deleteDb();
            deleteSucceeded = true;
          } finally {
            if (deleteSucceeded || this.transport.isClosed?.()) {
              await this.close();
            } else {
              this.lifecycle = transitionEngineClientLifecycle(this.lifecycle, {
                type: "DELETE_ABORTED",
              });
              this.handleInvalidation(ENGINE_SLICE_IDS);
            }
          }
        });
        this.lifecycle = transitionEngineClientLifecycle(this.lifecycle, {
          promise: pending,
          type: "BEGIN_DELETE",
        });
        return pending;
      };
    }
    if (typeof transport.subscribePushEvents === "function") {
      this.hasTransportPush = true;
      this.unsubscribeTransportPush = transport.subscribePushEvents({
        onEngineRestart: () => {
          // Views are read again: what the old engine announced last may be lost.
          this.handleInvalidation(ENGINE_SLICE_IDS);
          emitTo(this.engineRestartListeners, undefined);
        },
        onHttpMetric: (event) => emitTo(this.httpMetricListeners, event),
        onInvalidateSlices: (sliceKeys) => this.handleInvalidation(sliceKeys),
        onPaymentRequired: (organizationId) =>
          emitTo(this.paymentRequiredListeners, organizationId),
        onSyncError: (message) => emitTo(this.syncErrorListeners, message),
        onSyncStatus: (status) => emitTo(this.syncStatusListeners, status),
        onSyncTrace: (message) => emitTo(this.syncTraceListeners, message),
      });
    } else {
      this.hasTransportPush = false;
      this.unsubscribeTransportPush = null;
    }
  }

  getSnapshot<K extends EngineSliceId>(
    slice: K,
    params?: EngineSliceParamsMap[K],
  ): EngineSliceView<K> {
    const key = canonicalizeSliceKey(slice, params);
    const entry = this.bySlice[slice].get(key);
    return entry ? entry.machine.view : initialLoadingSliceView(slice);
  }

  private isActive(): boolean {
    return this.lifecycle.status === "open";
  }

  private isClosed(): boolean {
    return (
      this.lifecycle.status === "closing" || this.lifecycle.status === "closed"
    );
  }

  private assertActive(): void {
    if (this.lifecycle.status === "deleting") {
      throw new Error("EngineClient is deleting database.");
    }
    if (this.isClosed()) {
      throw new Error("EngineClient is closed.");
    }
  }

  subscribe<K extends EngineSliceId>(
    slice: K,
    listener: () => void,
    params?: EngineSliceParamsMap[K],
  ): () => void {
    if (this.isClosed()) {
      return () => {};
    }
    const entry = this.getOrCreateEntry(slice, params);
    entry.listeners.add(listener);
    if (
      this.isActive() &&
      (entry.machine.status === "idle" || entry.machine.status === "error")
    ) {
      this.startBackgroundFetch(entry);
    }
    return () => {
      entry.listeners.delete(listener);
      this.pruneUnsubscribedEntries();
    };
  }

  async refreshSlice<K extends EngineSliceId>(
    slice: K,
    params?: EngineSliceParamsMap[K],
  ): Promise<EngineSliceSnapshot<K>> {
    this.assertActive();
    const entry = this.getOrCreateEntry(slice, params);
    return this.fetchEntry(entry);
  }

  async dispatch(
    command: EngineClientCommand,
  ): Promise<EngineClientCommandResult> {
    this.assertActive();
    const result = await this.transport.execute(command);
    if (this.isActive() && !this.hasTransportPush) {
      const dirty = dirtySlicesForRustCommand(command, result);
      if (dirty.length > 0) {
        this.handleInvalidation(dirty);
      }
      if (result.kind === "syncStatus") {
        emitTo(this.syncStatusListeners, result.status);
      }
    }
    return result;
  }

  async getRevisions(): Promise<ReadonlyArray<EngineSliceRevisionEntry>> {
    this.assertActive();
    const result = await this.transport.execute({
      method: "listSliceRevisions",
    });
    if (result.kind !== "sliceRevisions") {
      throw new Error(
        `Unexpected response kind "${result.kind}" for listSliceRevisions.`,
      );
    }
    return result.revisions;
  }

  private subscribeSet<T>(
    set: Set<(value: T) => void>,
    listener: (value: T) => void,
  ): () => void {
    if (this.isClosed()) return () => {};
    set.add(listener);
    return () => {
      set.delete(listener);
    };
  }

  onEngineRestart(listener: () => void): () => void {
    return this.subscribeSet(this.engineRestartListeners, listener);
  }

  onHttpMetric(listener: (event: EngineHttpMetricEvent) => void): () => void {
    return this.subscribeSet(this.httpMetricListeners, listener);
  }

  onPaymentRequired(listener: (organizationId: string) => void): () => void {
    return this.subscribeSet(this.paymentRequiredListeners, listener);
  }

  onSyncStatus(listener: (status: EngineWasmSyncStatus) => void): () => void {
    return this.subscribeSet(this.syncStatusListeners, listener);
  }

  onSyncError(listener: (message: string) => void): () => void {
    return this.subscribeSet(this.syncErrorListeners, listener);
  }

  onSyncTrace(listener: (message: string) => void): () => void {
    return this.subscribeSet(this.syncTraceListeners, listener);
  }

  close(): Promise<void> {
    if (
      this.lifecycle.status === "closing" ||
      this.lifecycle.status === "closed"
    ) {
      return this.lifecycle.promise;
    }
    const promise = this.performClose();
    this.lifecycle = transitionEngineClientLifecycle(this.lifecycle, {
      promise,
      type: "BEGIN_CLOSE",
    });
    return promise;
  }

  terminateNow(): void {
    if (this.lifecycle.status === "closed") return;
    this.clearSubscriptionsAndCaches();
    if (this.transport.terminateNow) {
      this.transport.terminateNow();
    } else {
      void Promise.resolve(this.transport.close?.()).catch(() => undefined);
    }
    const settled = Promise.resolve();
    this.lifecycle = transitionEngineClientLifecycle(
      transitionEngineClientLifecycle(this.lifecycle, {
        promise: settled,
        type: "BEGIN_CLOSE",
      }),
      { type: "CLOSE_SETTLED" },
    );
  }

  private clearSubscriptionsAndCaches(): void {
    this.unsubscribeTransportPush?.();
    for (const slice of ENGINE_SLICE_IDS) {
      this.bySlice[slice].clear();
    }
    this.accessOrder.clear();
    this.engineRestartListeners.clear();
    this.httpMetricListeners.clear();
    this.paymentRequiredListeners.clear();
    this.syncStatusListeners.clear();
    this.syncErrorListeners.clear();
    this.syncTraceListeners.clear();
  }

  private async performClose(): Promise<void> {
    this.clearSubscriptionsAndCaches();
    try {
      await this.transport.close?.();
    } finally {
      this.lifecycle = transitionEngineClientLifecycle(this.lifecycle, {
        type: "CLOSE_SETTLED",
      });
    }
  }

  private touchAccessOrder(key: string, slice: EngineSliceId): void {
    this.accessOrder.delete(key);
    this.accessOrder.set(key, slice);
  }

  private deleteEntry(slice: EngineSliceId, key: string): void {
    this.bySlice[slice].delete(key);
    this.accessOrder.delete(key);
  }

  private getOrCreateEntry<K extends EngineSliceId>(
    slice: K,
    params: EngineSliceParamsMap[K] | undefined,
  ): SliceCacheEntry<K> {
    const map = this.bySlice[slice];
    const key = canonicalizeSliceKey(slice, params);
    const existing = map.get(key);
    if (existing) {
      this.touchAccessOrder(key, slice);
      return existing;
    }
    const created: SliceCacheEntry<K> = {
      key,
      listeners: new Set(),
      machine: createInitialSliceMachineState(slice),
      params,
      slice,
    };
    map.set(key, created);
    this.touchAccessOrder(key, slice);
    this.pruneUnsubscribedEntries(key);
    return created;
  }

  private isIdleUnsubscribed(
    slice: EngineSliceId,
    key: string,
    protectedKey?: string,
  ): boolean {
    if (key === protectedKey) return false;
    const entry = this.bySlice[slice].get(key);
    return (
      entry !== undefined &&
      entry.listeners.size === 0 &&
      entry.machine.status !== "fetching"
    );
  }

  private pruneUnsubscribedEntries(protectedKey?: string): void {
    const idleKeys: Array<{
      readonly key: string;
      readonly slice: EngineSliceId;
    }> = [];
    for (const [key, slice] of this.accessOrder) {
      if (this.isIdleUnsubscribed(slice, key, protectedKey)) {
        idleKeys.push({ key, slice });
      }
    }
    const toDrop = idleKeys.length - MAX_CACHED_UNSUBSCRIBED_ENTRIES;
    for (let i = 0; i < toDrop; i += 1) {
      const target = idleKeys[i];
      if (target) {
        this.deleteEntry(target.slice, target.key);
      }
    }
  }

  private applyEvent<K extends EngineSliceId>(
    entry: SliceCacheEntry<K>,
    event: EngineSliceMachineEvent<K>,
  ): void {
    const transition = transitionEngineSliceMachine(entry.machine, event);
    entry.machine = transition.state;
    if (transition.viewChanged) {
      for (const listener of Array.from(entry.listeners)) {
        invokeListenerSafely(listener);
      }
    }
    if (transition.effect?.type === "SCHEDULE_REFETCH" && this.isActive()) {
      if (entry.listeners.size > 0) {
        this.startBackgroundFetch(entry);
      } else {
        this.deleteEntry(entry.slice, entry.key);
      }
    }
  }

  private startBackgroundFetch<K extends EngineSliceId>(
    entry: SliceCacheEntry<K>,
  ): void {
    void this.fetchEntry(entry).catch(() => {
      // Failure is recorded on the slice view and delivered to subscribers.
    });
  }

  private async fetchEntry<K extends EngineSliceId>(
    entry: SliceCacheEntry<K>,
  ): Promise<EngineSliceSnapshot<K>> {
    const requestId = this.nextRequestId;
    this.nextRequestId += 1;
    this.applyEvent(entry, { requestId, type: "START_FETCH" });
    try {
      const snapshotInput = buildEngineSliceSnapshotInput(
        entry.slice,
        entry.params,
      );
      const command: EngineClientCommand = {
        ...snapshotInput,
        method: "getSliceSnapshot",
      };
      const result = await this.transport.execute(command);
      if (this.isClosed()) {
        throw new Error("EngineClient is closed.");
      }
      if (result.kind !== "sliceSnapshot") {
        throw new Error(
          `Unexpected response kind "${result.kind}" for getSliceSnapshot("${entry.slice}").`,
        );
      }
      const typedSnapshot = narrowEngineSliceSnapshot(
        entry.slice,
        result.snapshot,
      );
      if (typedSnapshot === null) {
        throw new Error(
          `Mismatched slice snapshot: expected "${entry.slice}", received "${result.snapshot.slice}".`,
        );
      }
      this.applyEvent(entry, {
        requestId,
        snapshot: typedSnapshot,
        type: "FETCH_SUCCEEDED",
      });
      this.pruneUnsubscribedEntries();
      return typedSnapshot;
    } catch (error: unknown) {
      if (!this.isClosed()) {
        this.applyEvent(entry, {
          error: describeEngineError(error),
          requestId,
          type: "FETCH_FAILED",
        });
        this.pruneUnsubscribedEntries();
      }
      throw error;
    }
  }

  private invalidateSliceEntries<K extends EngineSliceId>(slice: K): void {
    const map = this.bySlice[slice];
    for (const entry of Array.from(map.values())) {
      if (entry.listeners.size === 0 && entry.machine.status !== "fetching") {
        this.deleteEntry(slice, entry.key);
        continue;
      }
      this.applyEvent(entry, { type: "INVALIDATED" });
    }
  }

  private handleInvalidation(rawSliceKeys: ReadonlyArray<string>): void {
    if (this.isClosed()) {
      return;
    }
    for (const slice of normalizeInvalidatedSlices(rawSliceKeys)) {
      this.invalidateSliceEntries(slice);
    }
  }
}

/**
 * Creates a host-agnostic reactive {@link EngineClient} over any
 * {@link EngineTransport} (Web Worker coordinator, Electrobun/Capacitor/CLI
 * native host, or direct WASM host).
 */
export function createEngineClient(transport: EngineTransport): EngineClient {
  return new EngineClientImpl(transport);
}
