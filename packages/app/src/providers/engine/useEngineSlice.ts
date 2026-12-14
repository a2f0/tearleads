import type {
  EngineClient,
  EngineSliceId,
  EngineSliceParamsMap,
  EngineSliceStateMap,
  EngineSliceView,
  EngineWasmSyncStatus,
} from "@tearleads/client-sdk";
import { useEffect, useState } from "react";
import { useEngineSliceSnapshot } from "../sdk/useTearleadsSubscription";
import { useIdentityEngineClient } from "./useIdentityEngineClient";

/**
 * Subscribes to subsequent ready updates of a Rust {@link EngineClient} slice,
 * skipping the initial ready hydration emission.
 */
export function subscribeEngineSliceUpdates<K extends EngineSliceId>(
  client: EngineClient,
  slice: K,
  onUpdate: (state: EngineSliceStateMap[K]) => void,
  params?: EngineSliceParamsMap[K],
): () => void {
  // EngineClient.subscribe only hydrates entries that are currently idle or
  // errored. If another consumer already hydrated this slice, or if it is
  // recovering from an error state, the very next ready emission is a real
  // state transition and must not be discarded.
  const initialStatus = client.getSnapshot(slice, params).status;
  let initialized = initialStatus === "ready" || initialStatus === "error";
  return client.subscribe(
    slice,
    () => {
      const view = client.getSnapshot(slice, params);
      if (view.status !== "ready") return;
      if (!initialized) {
        initialized = true;
        return;
      }
      onUpdate(view.state);
    },
    params,
  );
}

export interface OptionalEngineSliceOptions {
  readonly enabled?: boolean | undefined;
}

/**
 * Subscribes to a live SQLite-backed Rust {@link EngineClient} ViewModel slice
 * when `EngineProvider` has an identity-matched ready client, or returns `null`
 * when the Rust engine is unavailable, switching identities, not yet open, or
 * `options.enabled` is `false`.
 */
export function useOptionalEngineSlice<K extends EngineSliceId>(
  slice: K,
  params?: EngineSliceParamsMap[K],
  options?: OptionalEngineSliceOptions,
): EngineSliceView<K> | null {
  const client = useIdentityEngineClient();
  const enabled = options?.enabled ?? true;
  return useEngineSliceSnapshot(enabled ? client : null, slice, params);
}

/**
 * Returns the latest push-delivered Rust sync status for the active
 * identity-matched {@link EngineClient}, scoping the stored value to its client
 * so swapping or closing clients never renders stale status from a retired engine.
 */
export function useEngineSyncStatus(): EngineWasmSyncStatus | null {
  const client = useIdentityEngineClient();
  const [scoped, setScoped] = useState<{
    readonly client: EngineClient | null;
    readonly status: EngineWasmSyncStatus | null;
  }>({ client: null, status: null });

  useEffect(() => {
    if (!client) {
      return undefined;
    }
    let cancelled = false;
    let receivedPush = false;
    const unsubscribe = client.onSyncStatus((status) => {
      receivedPush = true;
      setScoped({ client, status });
    });
    void client
      .dispatch({ method: "syncStatus" })
      .then((res) => {
        if (!cancelled && !receivedPush && res.kind === "syncStatus") {
          setScoped({ client, status: res.status });
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [client]);

  return scoped.client === client ? scoped.status : null;
}
