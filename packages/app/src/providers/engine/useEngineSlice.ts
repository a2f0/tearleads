import type {
  EngineClient,
  EngineSliceId,
  EngineSliceParamsMap,
  EngineSliceView,
  EngineWasmSyncStatus,
} from "@tearleads/client-sdk";
import { subscribeEngineSliceUpdates } from "@tearleads/client-sdk/engine-workflows";
import { useEffect, useState } from "react";
import { useEngineSliceSnapshot } from "../sdk/useTearleadsSubscription";
import { useIdentityEngineClient } from "./useIdentityEngineClient";

export { subscribeEngineSliceUpdates };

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
