import type {
  DocumentMutationFailureResponse,
  DocumentSyncErrorResponse,
} from "@tearleads/validators/response";
import {
  buildDocumentSyncErrorBody,
  DocumentMutationError,
  toDocumentMutationFailureCode,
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
  const code = toDocumentMutationFailureCode(error.code);
  return {
    ...(code === undefined ? {} : { code }),
    error: error.error,
  };
}

export function documentSyncErrorBody(
  error: ReturnType<typeof handleDocumentMutationError>,
): DocumentSyncErrorResponse {
  return buildDocumentSyncErrorBody(error);
}
