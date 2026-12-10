import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import {
  DOCUMENT_PROJECTION_ERROR_CODES,
  isDocumentSyncErrorCode,
} from "@tearleads/validators/response";
import {
  DocumentContentKeyBundleError,
  getLatestDocumentContentKeyBundleProjection,
  type StoredDocumentContentKeyBundle,
} from "../../access/read/documentContentKeyStore";
import type { resolveCurrentDocumentKekTargets } from "../../access/read/documentKekTargets";
import { DocumentWriterProjectionError } from "./writerProjectionError";

export async function loadWriterProjectionContentKey(
  executor: DatabaseSession,
  documentId: string,
  documentKekTargets: Awaited<
    ReturnType<typeof resolveCurrentDocumentKekTargets>
  >,
  /** The latest bundle the batch read holds for this document, if any. */
  latestBundle?: StoredDocumentContentKeyBundle,
): Promise<
  NonNullable<
    Awaited<ReturnType<typeof getLatestDocumentContentKeyBundleProjection>>
  >
> {
  try {
    const contentKeyBundle = await getLatestDocumentContentKeyBundleProjection(
      { currentTargets: documentKekTargets, documentId, latestBundle },
      executor,
    );
    if (!contentKeyBundle)
      throw new DocumentWriterProjectionError(
        "Document content-key bundle missing",
        409,
        DOCUMENT_PROJECTION_ERROR_CODES.contentKeyBundleMissing,
      );
    return contentKeyBundle;
  } catch (error) {
    if (error instanceof DocumentContentKeyBundleError)
      throw new DocumentWriterProjectionError(
        error.message,
        409,
        isDocumentSyncErrorCode(error.code) ? error.code : undefined,
      );
    throw error;
  }
}
