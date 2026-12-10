import { KeyingVerificationError } from "@tearleads/crypto";
import type { DocumentSyncResponse } from "@tearleads/validators/response";
import { projectionIntegrityErrorCode } from "../../../data/documents/shared/projection/freshProjectionRetry";
import type { DocumentSyncPlan } from "../../../data/documents/shared/sync/documentSyncTypes";
import { isDocumentSyncUpdateIsolationError } from "../../../data/documents/shared/sync/documentSyncUpdateIsolation";
import { rethrowKeyingVerificationError } from "../../../data/keyingProjectionVerification/error";
import { DocumentRawHistoryUnavailableError } from "../syncPlan/syncContentKeys";

export const REFRESH_CACHED_PROJECTION = Symbol("refresh cached projection");
export const SUBMITTED_PLAN_MISMATCH = Symbol("submitted plan mismatch");

/**
 * The server omits `authorizationTargets` for updates matching the submitted
 * `expectedTargetHash`, and omits the submitted `contentKeyEpoch` bundle from
 * `response.contentKeyBundles`. If the verified writer projection has since
 * moved and this response relies on either omission, validating it against the
 * newer plan would refill omitted wire fields from the wrong bundle.
 */
export function responseDependsOnStaleSubmittedPlan(
  submittedPlan: DocumentSyncPlan,
  materializedPlan: DocumentSyncPlan,
  response: DocumentSyncResponse,
): boolean {
  const omittedTargetsStale =
    submittedPlan.expectedTargetHash !== materializedPlan.expectedTargetHash &&
    response.updates.some(
      (update) => update.authorizationTargets === undefined,
    );
  const omittedBundleStale =
    submittedPlan.contentKeyEpoch !== materializedPlan.contentKeyEpoch &&
    !response.contentKeyBundles.some(
      (bundle) => bundle.contentKeyEpoch === submittedPlan.contentKeyEpoch,
    );
  return omittedTargetsStale || omittedBundleStale;
}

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
