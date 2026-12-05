import { KeyingVerificationError } from "@tearleads/crypto";
import { projectionIntegrityErrorCode } from "../../../data/documents/shared/projection/freshProjectionRetry";
import { isDocumentSyncUpdateIsolationError } from "../../../data/documents/shared/sync/documentSyncUpdateIsolation";
import { rethrowKeyingVerificationError } from "../../../data/keyingProjectionVerification/error";
import { DocumentRawHistoryUnavailableError } from "../syncPlan/syncContentKeys";

export const REFRESH_CACHED_PROJECTION = Symbol("refresh cached projection");

export function handleReadOnlyProjectionCompletionError(
  error: unknown,
  input: {
    allowCachedProjectionRefresh: boolean;
    historyVerification?: boolean | undefined;
  },
):
  | DocumentRawHistoryUnavailableError
  | null
  | typeof REFRESH_CACHED_PROJECTION {
  if (isDocumentSyncUpdateIsolationError(error)) {
    throw error;
  }
  if (error instanceof DocumentRawHistoryUnavailableError) {
    if (input.allowCachedProjectionRefresh) {
      return error;
    }
    throw error;
  }
  if (
    input.allowCachedProjectionRefresh &&
    error instanceof KeyingVerificationError &&
    (error.code === "invalid_shape" || error.code === "missing_dependency")
  ) {
    return REFRESH_CACHED_PROJECTION;
  }
  // The document-store `document.sync` boundary owns durable reporting; this
  // helper only decides whether an ordinary projection miss is retryable.
  rethrowKeyingVerificationError(error);
  if (
    projectionIntegrityErrorCode(error) ||
    input.historyVerification === true
  ) {
    throw error;
  }
  return null;
}
