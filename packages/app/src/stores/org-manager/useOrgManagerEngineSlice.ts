import type {
  EngineSliceParamsMap,
  EngineSliceView,
} from "@tearleads/client-sdk";
import { useOptionalEngineSlice } from "../../providers/engine/useEngineSlice";

/**
 * Subscribes to the live SQLite-backed Rust `"org-manager"` ViewModel slice
 * when `EngineProvider` has an open `EngineClient`, or returns `null` in
 * legacy mode.
 */
export function useOrgManagerEngineSlice(
  params?: EngineSliceParamsMap["org-manager"],
): EngineSliceView<"org-manager"> | null {
  return useOptionalEngineSlice("org-manager", params);
}
