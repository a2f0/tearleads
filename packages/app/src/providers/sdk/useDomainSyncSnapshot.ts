import type {
  DomainScope,
  DomainSyncSnapshot,
  EngineClient,
  EngineWasmSyncStatus,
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
  subscribe: (listener: () => void) => () => void;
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
  let hydrated = false;
  let unsubscribeEngine: (() => void) | null = null;
  const listeners = new Set<() => void>();

  const apply = (status: EngineWasmSyncStatus | null) => {
    hydrated = true;
    retrying = status !== null && isEngineSyncRetrying(status);
    snapshot = projectEngineSyncSnapshot(status, snapshot);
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
