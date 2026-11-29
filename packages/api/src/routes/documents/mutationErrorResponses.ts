import {
  DOCUMENT_SYNC_ERROR_CODES,
  type DocumentMutationFailureResponse,
  type DocumentSyncErrorResponse,
  isDocumentSyncErrorCode,
} from "@tearleads/validators/response";
import { DocumentMutationError } from "../../services/documents/documentMutations";

export function handleDocumentMutationError(error: unknown) {
  if (error instanceof DocumentMutationError) {
    return {
      code: error.code,
      details: error.details,
      error: error.message,
      status: error.status,
    };
  }

  throw error;
}

/** Why a staged baseline's stage refused the commit, when it did. */
function baselineStageCodeField(
  error: ReturnType<typeof handleDocumentMutationError>,
) {
  const baselineStageCode = error.details?.baselineStageCode;
  return baselineStageCode === undefined ? {} : { baselineStageCode };
}

export function documentMutationErrorBody(
  error: ReturnType<typeof handleDocumentMutationError>,
): DocumentMutationFailureResponse {
  return {
    ...baselineStageCodeField(error),
    ...(error.code === undefined ? {} : { code: error.code }),
    error: error.error,
  };
}

export function documentSyncErrorBody(
  error: ReturnType<typeof handleDocumentMutationError>,
): DocumentSyncErrorResponse {
  const code = isDocumentSyncErrorCode(error.code)
    ? error.code
    : DOCUMENT_SYNC_ERROR_CODES.conflict;
  if (code === DOCUMENT_SYNC_ERROR_CODES.stateStale) {
    return {
      code,
      error: error.error,
      ...(error.details?.principalHeads
        ? { principalHeads: [...error.details.principalHeads] }
        : {}),
    };
  }
  if (
    code === DOCUMENT_SYNC_ERROR_CODES.peerOwned ||
    code === DOCUMENT_SYNC_ERROR_CODES.dependencyUncommitted
  ) {
    return {
      code,
      error: error.error,
      ...(error.details?.peerFrontiers
        ? { peerFrontiers: [...error.details.peerFrontiers] }
        : {}),
    };
  }
  return { ...baselineStageCodeField(error), code, error: error.error };
}
