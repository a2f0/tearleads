import {
  type DomainScope,
  type DomainSyncSnapshot,
  type EngineClient,
  type EngineWasmSyncStatus,
  isStorageFullError,
} from "@tearleads/client-sdk";
import { isEngineSyncRetrying } from "@tearleads/client-sdk/engine-workflows";
import { useCallback, useEffect, useState } from "react";
import { useIdentityEngineClient } from "../engine/useIdentityEngineClient";
import {
  isEngineStructuralSyncActive,
  projectEngineSyncSnapshot,
} from "./engineSyncSnapshotProjection";
import { useTearleadsExternalValue } from "./useTearleadsSubscription";

function useSubscribeEngineSyncStatus(
  engineClient: EngineClient | null,
  onStatus: (status: EngineWasmSyncStatus | null) => void,
): void {
  useEffect(() => {
    if (!engineClient) {
      onStatus(null);
      return undefined;
    }
    let active = true;
    const apply = (status: EngineWasmSyncStatus | null) => {
      if (active) onStatus(status);
    };
    const unsubscribe = engineClient.onSyncStatus(apply);
    void engineClient
      .dispatch({ method: "syncStatus" })
      .then((res) => {
        if (res.kind === "syncStatus") apply(res.status);
      })
      .catch(() => {
        apply(null);
      });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [engineClient, onStatus]);
}

const EMPTY_ENGINE_SYNC_SNAPSHOT: DomainSyncSnapshot =
  projectEngineSyncSnapshot(null, null);

interface EngineSyncSnapshotStore {
  getRetrying: () => boolean;
  getSnapshot: () => DomainSyncSnapshot;
  getStorageFullLaneKeys: () => ReadonlyArray<string>;
  subscribe: (listener: () => void) => () => void;
}

const NO_STORAGE_FULL_LANES: ReadonlyArray<string> = [];

function stringArraysEqual(
  left: ReadonlyArray<string>,
  right: ReadonlyArray<string>,
): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

/**
 * Returns the sorted lane keys currently failing with a local storage-full
 * error (from `status.lastLaneErrors` or `status.primaryAttention`).
 */
export function selectStorageFullLaneKeys(
  status: EngineWasmSyncStatus | null,
): ReadonlyArray<string> {
  if (status === null) return NO_STORAGE_FULL_LANES;
  const keys: string[] = [];
  for (const [laneKey, errorText] of Object.entries(
    status.lastLaneErrors ?? {},
  )) {
    if (isStorageFullError(errorText)) {
      keys.push(laneKey);
    }
  }
  if (
    status.primaryAttention !== null &&
    isStorageFullError(status.primaryAttention)
  ) {
    keys.push("primaryAttention");
  }
  if (keys.length === 0) return NO_STORAGE_FULL_LANES;
  keys.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  return keys;
}

const syncSnapshotStoresByClient = new WeakMap<
  EngineClient,
  EngineSyncSnapshotStore
>();

function getOrCreateEngineSyncSnapshotStore(
  engineClient: EngineClient,
): EngineSyncSnapshotStore {
  const existing = syncSnapshotStoresByClient.get(engineClient);
  if (existing) return existing;

  let snapshot = projectEngineSyncSnapshot(null, null);
  let retrying = false;
  let storageFullLaneKeys: ReadonlyArray<string> = NO_STORAGE_FULL_LANES;
  let hydrated = false;
  let unsubscribeEngine: (() => void) | null = null;
  const listeners = new Set<() => void>();

  const apply = (status: EngineWasmSyncStatus | null) => {
    hydrated = true;
    retrying = status !== null && isEngineSyncRetrying(status);
    snapshot = projectEngineSyncSnapshot(status, snapshot);
    const nextStorageFullLaneKeys = selectStorageFullLaneKeys(status);
    if (!stringArraysEqual(storageFullLaneKeys, nextStorageFullLaneKeys)) {
      storageFullLaneKeys = nextStorageFullLaneKeys;
    }
    for (const listener of [...listeners]) {
      listener();
    }
  };

  const ensureSubscribed = () => {
    if (unsubscribeEngine !== null) return;
    let receivedPush = false;
    unsubscribeEngine = engineClient.onSyncStatus((status) => {
      receivedPush = true;
      apply(status);
    });
    void engineClient
      .dispatch({ method: "syncStatus" })
      .then((res) => {
        if (listeners.size === 0 || receivedPush) return;
        if (res.kind === "syncStatus") apply(res.status);
      })
      .catch(() => {
        if (listeners.size === 0 || receivedPush) return;
        if (!hydrated) apply(null);
      });
  };

  const store: EngineSyncSnapshotStore = {
    getRetrying: () => retrying,
    getSnapshot: () => snapshot,
    getStorageFullLaneKeys: () => storageFullLaneKeys,
    subscribe(listener) {
      listeners.add(listener);
      ensureSubscribed();
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          unsubscribeEngine?.();
          unsubscribeEngine = null;
        }
      };
    },
  };
  syncSnapshotStoresByClient.set(engineClient, store);
  return store;
}

const NOOP_SUBSCRIBE = () => () => undefined;

const GET_EMPTY_ENGINE_SYNC_SNAPSHOT = () => EMPTY_ENGINE_SYNC_SNAPSHOT;
const GET_NOT_RETRYING = () => false;
const GET_NO_STORAGE_FULL_LANES = () => NO_STORAGE_FULL_LANES;

function useEngineSyncStoreValue<T>(
  select: (store: EngineSyncSnapshotStore) => () => T,
  fallback: () => T,
): T {
  const engineClient = useIdentityEngineClient();
  const store = engineClient
    ? getOrCreateEngineSyncSnapshotStore(engineClient)
    : null;
  return useTearleadsExternalValue(
    store ? store.subscribe : NOOP_SUBSCRIBE,
    store ? select(store) : fallback,
  );
}

/** The active engine's sync snapshot, projected into domain sync lanes. */
export function useDomainSyncSnapshot(
  _domainScope: DomainScope,
): DomainSyncSnapshot {
  return useEngineSyncStoreValue(
    (store) => store.getSnapshot,
    GET_EMPTY_ENGINE_SYNC_SNAPSHOT,
  );
}

/**
 * Whether the active engine is quietly retrying transient failures with no
 * user-actionable refusal (`isEngineSyncRetrying`). Shares the snapshot store
 * subscription so callers add no extra RPCs.
 */
export function useEngineSyncRetrying(): boolean {
  return useEngineSyncStoreValue(
    (store) => store.getRetrying,
    GET_NOT_RETRYING,
  );
}

/**
 * Sorted lane keys currently failing with a `storage_full` error. Keeps a
 * stable array reference while the set of failing lanes is unchanged so
 * consumers only re-render when a lane enters or leaves the storage-full set.
 */
export function useEngineStorageFullLaneKeys(): ReadonlyArray<string> {
  return useEngineSyncStoreValue(
    (store) => store.getStorageFullLaneKeys,
    GET_NO_STORAGE_FULL_LANES,
  );
}

/**
 * Whether the scope's structural sync, which lists the container tree and
 * pulls each container's details, is still working.
 */
export function hasActiveStructuralSync(snapshot: DomainSyncSnapshot): boolean {
  return snapshot.lanes.some(
    (lane) =>
      lane.phase === "structural" &&
      (lane.running || lane.requested) &&
      lane.lastError === null,
  );
}

/**
 * {@link hasActiveStructuralSync} for the active engine client. A view that
 * only needs that re-renders when it flips, not on every lane's progress.
 */
export function useDomainStructuralSyncActive(
  _domainScope: DomainScope,
): boolean {
  const engineClient = useIdentityEngineClient();
  const [engineActive, setEngineActive] = useState<boolean>(
    () => engineClient !== null,
  );
  useEffect(() => {
    setEngineActive(engineClient !== null);
  }, [engineClient]);
  const handleStatus = useCallback((status: EngineWasmSyncStatus | null) => {
    setEngineActive(
      status === null ? false : isEngineStructuralSyncActive(status),
    );
  }, []);
  useSubscribeEngineSyncStatus(engineClient, handleStatus);

  return engineActive;
}
