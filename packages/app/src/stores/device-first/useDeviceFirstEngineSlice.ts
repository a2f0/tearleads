import type { EngineSliceView } from "@tearleads/client-sdk";
import {
  type OptionalEngineSliceOptions,
  useOptionalEngineSlice,
} from "../../providers/engine/useEngineSlice";

/**
 * Subscribes to the live SQLite-backed Rust `"runtime"` ViewModel slice when
 * `EngineProvider` has an open `EngineClient`, or returns `null` in legacy mode.
 */
export function useDeviceFirstEngineSlice(
  options?: OptionalEngineSliceOptions,
): EngineSliceView<"runtime"> | null {
  return useOptionalEngineSlice("runtime", undefined, options);
}
