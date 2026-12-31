import type { EngineClient } from "@tearleads/client-sdk";
import { useEffect } from "react";
import { useOptionalTearleads } from "../../sdk/TearleadsProvider";
import { bindEngineThumbnails } from "./engineThumbnailBackfill";

/**
 * Binds the active Rust `EngineClient` to `tearleads.thumbnails` once the
 * engine is ready, driving background thumbnail generation, Settings progress,
 * Clear Cache, System Monitor draw logs, and anonymous failure diagnostics.
 */
export function useEngineThumbnailRunner(input: {
  readonly enabled: boolean;
  readonly engineClient: EngineClient | null;
}): void {
  const { enabled, engineClient } = input;
  const tearleads = useOptionalTearleads();
  const thumbnails = tearleads?.thumbnails ?? null;

  useEffect(() => {
    if (!enabled || !engineClient || !thumbnails) {
      return undefined;
    }
    return bindEngineThumbnails({
      engineClient,
      thumbnailsFacade: thumbnails,
    });
  }, [enabled, engineClient, thumbnails]);
}
