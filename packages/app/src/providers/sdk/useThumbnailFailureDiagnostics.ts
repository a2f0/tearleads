import type { Tearleads } from "@tearleads/client-sdk";
import { useEffect } from "react";
import type { AppDiagnostics } from "../../host/AppDiagnostics";

/**
 * Forward thumbnails the device failed to draw to the host's diagnostics,
 * which reduce each to reviewed coarse fields and send the first of each kind
 * while the user shares anonymous telemetry. Drawn and refused sources stay
 * in the local log: a refusal describes the user's file, not a fault. Without
 * host diagnostics (Sentry disabled, demo, development) nothing subscribes.
 */
export function useThumbnailFailureDiagnostics(
  { subscribeDraws }: Pick<Tearleads["thumbnails"], "subscribeDraws">,
  diagnostics: AppDiagnostics | undefined,
): void {
  useEffect(() => {
    const report = diagnostics?.reportThumbnailFailure;
    if (!report) return;
    return subscribeDraws((draw) => {
      if (draw.outcome !== "failed") return;
      report({
        elapsedMs: draw.elapsedMs,
        error: draw.error,
        sourceBytes: draw.sourceBytes,
        sourceType: draw.sourceType,
        stage: draw.stage,
        trigger: draw.trigger,
      });
    });
  }, [subscribeDraws, diagnostics]);
}
