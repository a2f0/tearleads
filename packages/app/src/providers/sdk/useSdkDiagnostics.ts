import type { Tearleads } from "@tearleads/client-sdk";
import type { AppDiagnostics } from "../../host/AppDiagnostics";
import { useApiNetworkFailureDiagnostics } from "./useApiNetworkFailureDiagnostics";
import { useApiVersionDiagnostics } from "./useApiVersionDiagnostics";
import { useThumbnailFailureDiagnostics } from "./useThumbnailFailureDiagnostics";

/**
 * Connects the SDK's reports to the host's diagnostics: the API build to tag
 * reports with, API requests that got no response, and thumbnails the device
 * failed to draw. Each reaches the host only while the user shares anonymous
 * telemetry, reduced to reviewed coarse fields.
 */
export function useSdkDiagnostics(
  tearleads: Tearleads,
  diagnostics: AppDiagnostics | undefined,
): void {
  useApiVersionDiagnostics(tearleads.apiVersion, diagnostics);
  useApiNetworkFailureDiagnostics(tearleads, diagnostics);
  useThumbnailFailureDiagnostics(tearleads.thumbnails, diagnostics);
}
