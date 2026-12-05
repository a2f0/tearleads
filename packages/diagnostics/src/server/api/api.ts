import { apiErrorMessage, apiErrorTags } from "./apiDiagnostics";
import type { ApiDiagnosticOperation } from "./apiVocabulary";

export type { ApiDiagnosticOperation } from "./apiVocabulary";

/**
 * Formats an untrusted thrown value into a safe, operator-readable API error
 * summary constructed solely from reviewed vocabulary (operation label,
 * recognized driver/network error code, and HTTP error status). Raw exception
 * text, causes, SQL, URLs, and credentials are never included.
 */
export function formatSafeApiError(
  error: unknown,
  operation?: ApiDiagnosticOperation,
): string {
  if (error instanceof Error) {
    return apiErrorMessage(apiErrorTags(error, operation));
  }
  return apiErrorMessage(operation ? { api_operation: operation } : {});
}
