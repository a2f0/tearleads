import type {
  EngineSliceParamsMap,
  EngineSliceView,
} from "@tearleads/client-sdk";
import { mapEngineContainersToExplorerNodes } from "@tearleads/client-sdk/engine-workflows";
import { useOptionalEngineSlice } from "../../providers/engine/useEngineSlice";

export { mapEngineContainersToExplorerNodes };

/**
 * Subscribes to the live SQLite-backed Rust `"explorer"` ViewModel slice when
 * `EngineProvider` has an identity-matched open `EngineClient`, or returns
 * `null` in legacy mode.
 */
export function useExplorerEngineSlice(
  params?: EngineSliceParamsMap["explorer"],
): EngineSliceView<"explorer"> | null {
  return useOptionalEngineSlice("explorer", params);
}
