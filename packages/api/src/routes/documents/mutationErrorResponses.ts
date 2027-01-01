import type {
  DocumentMutationFailureResponse,
  DocumentSyncErrorResponse,
} from "@tearleads/validators/response";
import type { Context } from "hono";
import type { SessionEnv } from "../../middleware/session";
import {
  buildDocumentSyncErrorBody,
  DocumentMutationError,
  toDocumentMutationFailureCode,
} from "../../services/documents/documentMutations";
import { isCanonicalLowercaseUuid } from "../../utils/postgresSql";
import { respondToStatusError } from "../errorResponse";
import { respondToTransparencyProofError } from "../transparency/checkpointHeader";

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

function documentMutationErrorBody(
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

export function respondToDocumentMutationFailure(
  c: Context<SessionEnv>,
  error: unknown,
): Response {
  const proofError = respondToTransparencyProofError(c, error);
  if (proofError) return proofError;
  const result = handleDocumentMutationError(error);
  return c.json<DocumentMutationFailureResponse>(
    documentMutationErrorBody(result),
    result.status,
  );
}

export function invalidDocumentIdResponse(
  c: Context<SessionEnv>,
  documentId: string,
): Response | null {
  return isCanonicalLowercaseUuid(documentId)
    ? null
    : c.json({ error: "Invalid documentId" }, 400);
}

export function respondToDocumentReadError(
  c: Context<SessionEnv>,
  error: unknown,
  errorClass: Parameters<typeof respondToStatusError>[2],
  codedStatus?: Parameters<typeof respondToStatusError>[3],
): Response {
  return (
    respondToTransparencyProofError(c, error) ??
    respondToStatusError(c, error, errorClass, codedStatus)
  );
}
