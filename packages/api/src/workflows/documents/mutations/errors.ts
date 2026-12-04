import { KeyingVerificationError } from "@tearleads/crypto";
import {
  CONTAINER_MUTATION_ERROR_CODES,
  CONTAINER_UNAVAILABLE_ERROR_CODE,
  DOCUMENT_MUTATION_ERROR_CODES,
  DOCUMENT_NOT_FOUND_ERROR_CODE,
  DOCUMENT_SYNC_ERROR_CODES,
  type DocumentBaselineStageErrorCode,
  type DocumentMutationErrorCode,
  type DocumentPeerFrontier,
  type DocumentSyncErrorResponse,
  isDocumentSyncErrorCode,
  isPrincipalPolicyStaleErrorResponse,
  type ReferencedPrincipalStateResponse,
} from "@tearleads/validators/response";
import { DocumentKekTargetError } from "../../../access/read/documentKekTargets";
import { DocumentContentKeyBundleError } from "../../../access/write/documentContentKeyStore";
import { DocumentUpdatePayloadMissingError } from "../../../documents/documentUpdatePageRows";
import { DocumentUpdateReadError } from "../../../documents/documentUpdateStore";
import { keyingVerificationHttpStatus } from "../../../keyingProjectionRecords";
import {
  isSerializationFailure,
  isUniqueViolation,
} from "../../../utils/databaseErrors";
import { ContainerMutationError } from "../../containers/mutations";
import { ContainerWriterProjectionError } from "../../containers/writerProjection/types";
import { PrincipalPolicyProjectionError } from "../../principals/principalPolicyProjection";
import { StoredDocumentManifestError } from "../storedDocumentManifestVerification";

type DocumentMutationStatus = 400 | 403 | 404 | 409 | 503;

export class DocumentMutationError extends Error {
  constructor(
    message: string,
    readonly status: DocumentMutationStatus,
    readonly code?: DocumentMutationErrorCode | undefined,
    readonly details?:
      | {
          /**
           * With `document_sync_baseline_group_invalid` on a request that
           * commits a staged baseline: why its stage could not be used.
           */
          readonly baselineStageCode?:
            | DocumentBaselineStageErrorCode
            | undefined;
          /** With `document_sync_peer_owned`: each refused peer's frontier. */
          readonly peerFrontiers?: readonly DocumentPeerFrontier[] | undefined;
          readonly principalHeads?:
            | readonly ReferencedPrincipalStateResponse[]
            | undefined;
        }
      | undefined,
  ) {
    super(message);
    this.name = "DocumentMutationError";
  }
}

export function documentShapeError(message: string): DocumentMutationError {
  return new DocumentMutationError(message, 400);
}

export function documentSyncStateStale(message: string): DocumentMutationError {
  return new DocumentMutationError(
    message,
    409,
    DOCUMENT_SYNC_ERROR_CODES.stateStale,
  );
}

export function documentUpdateIdConflict(): DocumentMutationError {
  return new DocumentMutationError(
    "Document update id conflict",
    409,
    DOCUMENT_SYNC_ERROR_CODES.updateIdConflict,
  );
}

/**
 * The request extends, beyond its committed frontier, a peer another user
 * owns. Names those peers with their frontiers from before the request, so
 * the client rebases its unsent operations on them onto a fresh peer.
 */
export function documentPeerOwned(
  peerFrontiers: readonly DocumentPeerFrontier[],
): DocumentMutationError {
  return new DocumentMutationError(
    "Document peer is owned by another user",
    409,
    DOCUMENT_SYNC_ERROR_CODES.peerOwned,
    { peerFrontiers },
  );
}

/**
 * The request depends, past its committed frontier, on a peer's op the
 * server has not committed and the request does not carry earlier. Names
 * those peers with their frontiers from before the request, so the client
 * rebases its unsent operations off them onto a fresh peer.
 */
export function documentDependencyUncommitted(
  peerFrontiers: readonly DocumentPeerFrontier[],
): DocumentMutationError {
  return new DocumentMutationError(
    "Document update depends on an uncommitted operation",
    409,
    DOCUMENT_SYNC_ERROR_CODES.dependencyUncommitted,
    { peerFrontiers },
  );
}

export function documentManifestAlreadyExists(): DocumentMutationError {
  return new DocumentMutationError(
    "Document manifest already exists",
    409,
    DOCUMENT_MUTATION_ERROR_CODES.manifestAlreadyExists,
  );
}

/**
 * A cited container path element resolves to a retained manifest whose
 * `containers` row is gone (deleted). 409 rather than 404 because a
 * document-route 404 is the client's wipe signal; the code lets the client
 * tell this permanent condition from a transient conflict.
 */
export function documentContainerUnavailable(
  refLabel: string,
): DocumentMutationError {
  return new DocumentMutationError(
    `${refLabel} container unavailable`,
    409,
    DOCUMENT_MUTATION_ERROR_CODES.containerUnavailable,
  );
}

function containerMutationErrorCode(
  error: ContainerMutationError,
): DocumentMutationErrorCode | undefined {
  if (error.recovery === "state_stale") {
    return DOCUMENT_SYNC_ERROR_CODES.stateStale;
  }
  if (
    error.body?.code === CONTAINER_MUTATION_ERROR_CODES.descendantRekeysRequired
  ) {
    return DOCUMENT_SYNC_ERROR_CODES.descendantRekeysRequired;
  }
  if (
    error.body?.code === CONTAINER_MUTATION_ERROR_CODES.carriedRekeyLimitReached
  ) {
    return DOCUMENT_MUTATION_ERROR_CODES.carriedRekeyLimitReached;
  }
  return error.body?.code === CONTAINER_UNAVAILABLE_ERROR_CODE
    ? DOCUMENT_MUTATION_ERROR_CODES.containerUnavailable
    : undefined;
}

/**
 * The positively-verified "this document does not exist" failure. Clients
 * answer this code with a destructive local teardown, so it may only be thrown
 * after a direct existence check of the `documents` row — never for a missing
 * head, bundle, or container, which can also 404 without the document being
 * deleted.
 */
export function documentNotFound(): DocumentMutationError {
  return new DocumentMutationError(
    "Document not found",
    404,
    DOCUMENT_NOT_FOUND_ERROR_CODE,
  );
}

/**
 * Only documentNotFound() may reach the wire as a 404 on document routes —
 * clients answer that coded 404 with a destructive local teardown. A 404 from
 * a store lookup (missing head, bundle, or target) is not proof of deletion,
 * so it degrades to 409.
 */
function nonWipeStatus<Status extends number>(status: Status): Status | 409 {
  return status === 404 ? 409 : status;
}

function fromContainerMutationError(
  error: ContainerMutationError,
): DocumentMutationError {
  const stalePolicyBody = isPrincipalPolicyStaleErrorResponse(error.body)
    ? error.body
    : null;
  return new DocumentMutationError(
    error.message,
    nonWipeStatus(error.status),
    containerMutationErrorCode(error),
    stalePolicyBody
      ? { principalHeads: stalePolicyBody.principalHeads }
      : undefined,
  );
}

/**
 * A request's updates were not stored in the order it sent them, or a staged
 * baseline's segments not in index order. The database assigns a
 * transaction's update sequences in insert order, so this is a server fault
 * and never a client's: nothing the client changes makes a retry differ. It
 * is refused as a coded conflict and the write rolls back, so no reader is
 * served a group out of order; a retry is safe and inserts again.
 */
export function documentUpdatesStoredOutOfOrder(): DocumentMutationError {
  return new DocumentMutationError(
    "Document updates were not stored in request order",
    409,
    DOCUMENT_SYNC_ERROR_CODES.conflict,
  );
}

export function toMutationError(error: unknown): DocumentMutationError | null {
  if (error instanceof DocumentMutationError) {
    return error;
  }

  if (error instanceof DocumentContentKeyBundleError) {
    return new DocumentMutationError(
      error.message,
      nonWipeStatus(error.status),
      error.code,
    );
  }

  if (
    error instanceof DocumentUpdateReadError ||
    error instanceof DocumentUpdatePayloadMissingError
  ) {
    return new DocumentMutationError(error.message, error.status);
  }

  if (error instanceof DocumentKekTargetError) {
    return new DocumentMutationError(
      error.message,
      nonWipeStatus(error.status),
      error.code,
    );
  }

  if (error instanceof PrincipalPolicyProjectionError) {
    return new DocumentMutationError(error.message, error.status);
  }

  if (error instanceof ContainerMutationError) {
    return fromContainerMutationError(error);
  }

  if (error instanceof ContainerWriterProjectionError) {
    return new DocumentMutationError(
      error.message,
      nonWipeStatus(error.status),
    );
  }

  if (error instanceof StoredDocumentManifestError) {
    return new DocumentMutationError(error.message, error.status);
  }

  if (error instanceof KeyingVerificationError) {
    return new DocumentMutationError(
      error.message,
      keyingVerificationHttpStatus(error),
    );
  }

  if (isUniqueViolation(error)) {
    // A unique violation that survives the explicit existence checks means a
    // concurrent request committed the same row between our read and write.
    // Surface it as a conflict rather than letting the driver error 500.
    return new DocumentMutationError("Document sync write conflict", 409);
  }

  if (isSerializationFailure(error)) {
    // Deadlock detection / serialization failure: the losing transaction was
    // rolled back by the database and a retry is expected to succeed.
    return new DocumentMutationError(
      "Document mutation transaction conflicted; retry",
      503,
    );
  }

  return null;
}

export function buildDocumentSyncErrorBody(input: {
  readonly code?: DocumentMutationErrorCode | undefined;
  readonly details?: DocumentMutationError["details"];
  readonly error: string;
}): DocumentSyncErrorResponse {
  const code = isDocumentSyncErrorCode(input.code)
    ? input.code
    : DOCUMENT_SYNC_ERROR_CODES.conflict;
  if (code === DOCUMENT_SYNC_ERROR_CODES.stateStale) {
    return {
      code,
      error: input.error,
      ...(input.details?.principalHeads
        ? { principalHeads: [...input.details.principalHeads] }
        : {}),
    };
  }
  if (
    code === DOCUMENT_SYNC_ERROR_CODES.peerOwned ||
    code === DOCUMENT_SYNC_ERROR_CODES.dependencyUncommitted
  ) {
    return {
      code,
      error: input.error,
      ...(input.details?.peerFrontiers
        ? { peerFrontiers: [...input.details.peerFrontiers] }
        : {}),
    };
  }
  const baselineStageCode = input.details?.baselineStageCode;
  return {
    ...(baselineStageCode === undefined ? {} : { baselineStageCode }),
    code,
    error: input.error,
  };
}
