import type { VersionedSliceSnapshot } from "@tearleads/app-domain/utils/rustViewModels";
import type {
  EngineClient,
  EngineSliceId,
  EngineSliceParamsMap,
  EngineSliceView,
} from "@tearleads/client-sdk";
import { useCallback, useRef, useSyncExternalStore } from "react";

const NOOP_UNSUBSCRIBE = () => {};

function canonicalizeEngineParamsValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeEngineParamsValue);
  }
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value)
      .filter(([, entryValue]) => entryValue !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    const normalized: Record<string, unknown> = {};
    for (const [key, entryValue] of entries) {
      normalized[key] = canonicalizeEngineParamsValue(entryValue);
    }
    return normalized;
  }
  return value;
}

function serializeEngineSliceParamsKey(params: unknown): string {
  if (params === undefined) {
    return "";
  }
  return JSON.stringify(canonicalizeEngineParamsValue(params));
}

export function useTearleadsStoreSnapshot<TSnapshot>(store: {
  readonly snapshot: TSnapshot;
  subscribe(listener: () => void): () => void;
}): TSnapshot {
  return useSyncExternalStore(
    store.subscribe,
    () => store.snapshot,
    () => store.snapshot,
  );
}

export function useTearleadsExternalValue<TValue>(
  subscribe: (listener: () => void) => () => void,
  getSnapshot: () => TValue,
): TValue {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useTearleadsExternalStoreSnapshot<TSnapshot>(store: {
  getSnapshot(): TSnapshot;
  subscribe(listener: () => void): () => void;
}): TSnapshot {
  return useTearleadsExternalValue(store.subscribe, store.getSnapshot);
}

/**
 * React `useSyncExternalStore` adapter over a slice-scoped Rust ViewModel
 * store returning `{ revision, state }`.
 */
export function useRustSliceSnapshot<TState>(store: {
  getVersionedSnapshot(): VersionedSliceSnapshot<TState>;
  subscribe(listener: () => void): () => void;
}): VersionedSliceSnapshot<TState> {
  return useTearleadsExternalValue(store.subscribe, store.getVersionedSnapshot);
}

/**
 * React `useSyncExternalStore` adapter over a live {@link EngineClient}
 * ViewModel slice. Stabilizes structurally equal parameter objects so inline
 * literals never thrash subscriptions.
 */
export function useEngineSliceSnapshot<K extends EngineSliceId>(
  client: EngineClient | null,
  slice: K,
  params?: EngineSliceParamsMap[K],
): EngineSliceView<K> | null {
  const paramsKey = serializeEngineSliceParamsKey(params);
  const stableParamsRef = useRef<{
    readonly key: string;
    readonly value: EngineSliceParamsMap[K] | undefined;
  }>({ key: paramsKey, value: params });
  if (stableParamsRef.current.key !== paramsKey) {
    stableParamsRef.current = { key: paramsKey, value: params };
  }

  const subscribe = useCallback(
    (listener: () => void) => {
      if (!client) {
        return NOOP_UNSUBSCRIBE;
      }
      // Depend on paramsKey so structurally identical object literals keep one subscription.
      void paramsKey;
      return client.subscribe(slice, listener, stableParamsRef.current.value);
    },
    [client, paramsKey, slice],
  );

  const getSnapshot = useCallback((): EngineSliceView<K> | null => {
    if (!client) {
      return null;
    }
    void paramsKey;
    return client.getSnapshot(slice, stableParamsRef.current.value);
  }, [client, paramsKey, slice]);

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
