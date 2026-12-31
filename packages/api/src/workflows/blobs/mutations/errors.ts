import { KeyingVerificationError } from "@tearleads/crypto";
import {
  BLOB_MUTATION_ERROR_CODES,
  type BlobMutationErrorCode,
  DOCUMENT_SYNC_ERROR_CODES,
} from "@tearleads/validators/response";
import { BlobKekTargetError } from "../../../access/read/blobKekTargets";
import { BlobContentKeyBundleError } from "../../../access/write/blobContentKeyStore";
import { keyingVerificationHttpStatus } from "../../../keyingProjectionRecords";
import { isSerializationFailure } from "../../../utils/databaseErrors";
import { ContainerMutationError } from "../../containers/mutations";
import { DocumentMutationError } from "../../documents/mutations";
import { PrincipalPolicyProjectionError } from "../../principals/reads/principalPolicyProjection";
import { BlobMutationError } from "./types";

/**
 * The shared path resolver (`assertCurrentContainerPathRefGroups`) raises
 * `container_unavailable` and `document_sync_state_stale` as document or
 * container mutation errors; blob binds/detaches map those to the blob
 * envelope (`container_unavailable` and `attachment_access_state_stale`) and
 * drop every other code, which belongs to document/container envelopes.
 */
function blobMutationErrorCode(
  code: string | undefined,
): BlobMutationErrorCode | undefined {
  if (code === BLOB_MUTATION_ERROR_CODES.containerUnavailable) {
    return BLOB_MUTATION_ERROR_CODES.containerUnavailable;
  }
  if (code === DOCUMENT_SYNC_ERROR_CODES.stateStale) {
    return BLOB_MUTATION_ERROR_CODES.attachmentAccessStateStale;
  }
  return undefined;
}

export function toMutationError(error: unknown): BlobMutationError | null {
  if (error instanceof BlobMutationError) {
    return error;
  }

  if (error instanceof DocumentMutationError) {
    return new BlobMutationError(
      error.message,
      error.status,
      blobMutationErrorCode(error.code),
    );
  }

  if (error instanceof ContainerMutationError) {
    return new BlobMutationError(
      error.message,
      error.status,
      blobMutationErrorCode(error.body?.code),
    );
  }

  if (error instanceof PrincipalPolicyProjectionError) {
    return new BlobMutationError(error.message, error.status);
  }

  if (error instanceof BlobContentKeyBundleError) {
    return new BlobMutationError(
      error.message,
      error.status,
      error.code === "targets_mismatch"
        ? BLOB_MUTATION_ERROR_CODES.attachmentAccessStateStale
        : undefined,
    );
  }

  if (error instanceof BlobKekTargetError) {
    return new BlobMutationError(error.message, error.status);
  }

  if (error instanceof KeyingVerificationError) {
    return new BlobMutationError(
      error.message,
      keyingVerificationHttpStatus(error),
    );
  }

  if (isSerializationFailure(error)) {
    return new BlobMutationError(
      "Blob mutation transaction conflicted; retry",
      503,
    );
  }

  return null;
}
