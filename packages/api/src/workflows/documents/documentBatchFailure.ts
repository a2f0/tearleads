import {
  DOCUMENT_PROJECTION_ERROR_CODES,
  type DocumentWriterProjectionBatchFailure,
  DocumentWriterProjectionBatchFailureSchema,
} from "@tearleads/validators/response";
import { ContainerWriterProjectionError } from "../containers/writerProjection";
import { PrincipalPolicyError } from "../principals/shared";
import { DocumentWriterProjectionError } from "./writerProjectionError";

function fromDocumentProjectionError(
  error: DocumentWriterProjectionError,
): DocumentWriterProjectionBatchFailure | null {
  if (error.status !== 403 && error.status !== 404 && error.status !== 409) {
    return null;
  }
  const parsed = DocumentWriterProjectionBatchFailureSchema.safeParse({
    ...(error.code === undefined ? {} : { code: error.code }),
    error: error.message,
    status: error.status,
  });
  return parsed.success
    ? parsed.data
    : { error: error.message, status: error.status };
}

function fromContainerProjectionError(
  error: ContainerWriterProjectionError,
): DocumentWriterProjectionBatchFailure | null {
  const status = error.status === 404 ? 409 : error.status;
  if (status !== 403 && status !== 409) return null;
  const code =
    error.status === 404
      ? DOCUMENT_PROJECTION_ERROR_CODES.containerUnavailable
      : error.status === 409
        ? DOCUMENT_PROJECTION_ERROR_CODES.containerConflict
        : undefined;
  return {
    ...(code === undefined ? {} : { code }),
    error: error.message,
    status,
  };
}

export function toDocumentBatchFailure(
  error: unknown,
): DocumentWriterProjectionBatchFailure | null {
  if (error instanceof PrincipalPolicyError && error.status !== 500) {
    const status = error.status === 404 ? 409 : error.status;
    return status === 403 || status === 409
      ? { error: error.message, status }
      : null;
  }
  if (error instanceof DocumentWriterProjectionError) {
    return fromDocumentProjectionError(error);
  }
  if (error instanceof ContainerWriterProjectionError) {
    return fromContainerProjectionError(error);
  }
  return null;
}
