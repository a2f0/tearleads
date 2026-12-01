import type {
  DocumentMutationFailureResponse,
  DocumentSyncErrorResponse,
} from "@tearleads/validators/response";
import {
  buildDocumentSyncErrorBody,
  DocumentMutationError,
} from "../../services/documents/documentMutations";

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
  return buildDocumentSyncErrorBody(error);
}
