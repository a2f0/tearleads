import type {
  EngineClient,
  EngineSliceId,
  EngineSliceParamsMap,
  EngineSliceView,
  EngineWasmSyncStatus,
} from "@tearleads/client-sdk";
import { useEffect, useState } from "react";
import { useEngineSliceSnapshot } from "../sdk/useTearleadsSubscription";
import { useOptionalEngineHost } from "./EngineProvider";

/**
 * Subscribes to a live SQLite-backed Rust {@link EngineClient} ViewModel slice
 * when `EngineProvider` has an active client, or returns `null` when the Rust
 * engine is unavailable or not yet open.
 */
export function useOptionalEngineSlice<K extends EngineSliceId>(
  slice: K,
  params?: EngineSliceParamsMap[K],
  enabled = true,
): EngineSliceView<K> | null {
  const engineHost = useOptionalEngineHost();
  return useEngineSliceSnapshot(
    enabled ? (engineHost?.client ?? null) : null,
    slice,
    params,
  );
}

/**
 * Returns the latest push-delivered Rust sync status for the active
 * {@link EngineClient}, scoping the stored value to its client so swapping or
 * closing clients never renders stale status from a retired engine.
 */
export function useEngineSyncStatus(): EngineWasmSyncStatus | null {
  const engineHost = useOptionalEngineHost();
  const client = engineHost?.client ?? null;
  const [scoped, setScoped] = useState<{
    readonly client: EngineClient | null;
    readonly status: EngineWasmSyncStatus | null;
  }>({ client: null, status: null });

  useEffect(() => {
    if (!client) {
      return undefined;
    }
    return client.onSyncStatus((status) => {
      setScoped({ client, status });
    });
  }, [client]);

  return scoped.client === client ? scoped.status : null;
}
