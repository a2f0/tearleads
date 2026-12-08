import type { VersionedSliceSnapshot } from "@tearleads/app-domain/utils/rustViewModels";
import { useSyncExternalStore } from "react";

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
