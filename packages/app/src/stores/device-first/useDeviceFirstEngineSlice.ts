import type { EngineSliceView } from "@tearleads/client-sdk";
import { useOptionalEngineSlice } from "../../providers/engine/useEngineSlice";

/**
 * Subscribes to the live SQLite-backed Rust `"runtime"` ViewModel slice when
 * `EngineProvider` has an open `EngineClient`, or returns `null` in legacy mode.
 */
export function useDeviceFirstEngineSlice(
  enabled = true,
): EngineSliceView<"runtime"> | null {
  return useOptionalEngineSlice("runtime", undefined, enabled);
}
