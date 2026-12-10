import type {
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
): EngineSliceView<K> | null {
  const engineHost = useOptionalEngineHost();
  return useEngineSliceSnapshot(engineHost?.client ?? null, slice, params);
}

/**
 * Returns the latest push-delivered Rust sync status for the active
 * {@link EngineClient}, resetting to `null` when the client closes or changes.
 */
export function useEngineSyncStatus(): EngineWasmSyncStatus | null {
  const engineHost = useOptionalEngineHost();
  const client = engineHost?.client ?? null;
  const [status, setStatus] = useState<EngineWasmSyncStatus | null>(null);

  useEffect(() => {
    setStatus(null);
    if (!client) {
      return undefined;
    }
    return client.onSyncStatus((next) => {
      setStatus(next);
    });
  }, [client]);

  return status;
}
