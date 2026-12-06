import {
  DOCUMENT_SYNC_CONTENT_KEY_EPOCH_AHEAD_ERROR_CODE,
  type DocumentMutationFailureResponse,
  type DocumentSyncErrorResponse,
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

export function documentMutationErrorBody(
  error: ReturnType<typeof handleDocumentMutationError>,
): DocumentMutationFailureResponse {
  return {
    ...(error.code === undefined ||
    error.code === DOCUMENT_SYNC_CONTENT_KEY_EPOCH_AHEAD_ERROR_CODE
      ? {}
      : { code: error.code }),
    error: error.error,
  };
}

export function documentSyncErrorBody(
  error: ReturnType<typeof handleDocumentMutationError>,
): DocumentSyncErrorResponse {
  return buildDocumentSyncErrorBody(error);
}
