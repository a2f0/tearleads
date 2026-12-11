import type {
  EngineSliceParamsMap,
  EngineSliceView,
} from "@tearleads/client-sdk";
import { useOptionalEngineSlice } from "../../providers/engine/useEngineSlice";

/**
 * Subscribes to the live SQLite-backed Rust `"document-history"` ViewModel
 * slice when `EngineProvider` has an open `EngineClient`, or returns `null` in
 * legacy mode.
 */
export function useDocumentHistoryEngineSlice(
  params?: EngineSliceParamsMap["document-history"],
): EngineSliceView<"document-history"> | null {
  return useOptionalEngineSlice("document-history", params);
}
