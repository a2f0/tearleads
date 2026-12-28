import {
  CARRIED_REKEY_STAGE_ERROR_CODES,
  type CarriedRekeyStageConflictErrorCode,
  type CarriedRekeyStageConflictErrorResponse,
  type CarriedRekeyStageNotFoundErrorResponse,
} from "@tearleads/validators/response";
import { ContainerMutationError } from "../mutations/errors";

export type CarriedRekeyStageStatus = 400 | 402 | 403 | 404 | 409;

export type CarriedRekeyStageErrorBody =
  | CarriedRekeyStageConflictErrorResponse
  | CarriedRekeyStageNotFoundErrorResponse
  | { readonly error: string };

export class CarriedRekeyStageError extends Error {
  constructor(
    message: string,
    readonly status: CarriedRekeyStageStatus,
    readonly code?: CarriedRekeyStageConflictErrorCode | undefined,
    readonly missingContainerIds?: readonly string[] | undefined,
    readonly staleContainerIds?: readonly string[] | undefined,
  ) {
    super(message);
    this.name = "CarriedRekeyStageError";
  }

  get body(): CarriedRekeyStageErrorBody {
    if (this.code === undefined) {
      return { error: this.message };
    }
    return {
      code: this.code,
      error: this.message,
      ...(this.missingContainerIds === undefined
        ? {}
        : { missingContainerIds: [...this.missingContainerIds] }),
      ...(this.staleContainerIds === undefined
        ? {}
        : { staleContainerIds: [...this.staleContainerIds] }),
    };
  }
}

export function carriedRekeyStageNotFound(
  status: 404 | 409 = 404,
): CarriedRekeyStageError {
  return new CarriedRekeyStageError(
    "Carried rekey stage not found",
    status,
    CARRIED_REKEY_STAGE_ERROR_CODES.notFound,
  );
}

export function carriedRekeyStageExpired(): CarriedRekeyStageError {
  return new CarriedRekeyStageError(
    "Carried rekey stage has expired",
    409,
    CARRIED_REKEY_STAGE_ERROR_CODES.expired,
  );
}

export function carriedRekeyStageLimitReached(
  scope: "organization" | "user" = "organization",
): CarriedRekeyStageError {
  return new CarriedRekeyStageError(
    scope === "user"
      ? "Per-user active carried rekey stage limit reached"
      : "Organization active carried rekey stage limit reached",
    409,
    CARRIED_REKEY_STAGE_ERROR_CODES.limitReached,
  );
}

export function carriedRekeyStageTargetMismatch(
  message = "Carried rekey stage target does not match committing mutation",
): CarriedRekeyStageError {
  return new CarriedRekeyStageError(
    message,
    409,
    CARRIED_REKEY_STAGE_ERROR_CODES.targetMismatch,
  );
}

export function carriedRekeyStageIncomplete(
  missingContainerIds: readonly string[],
): CarriedRekeyStageError {
  return new CarriedRekeyStageError(
    "Carried rekey stage is missing expected descendant rekeys",
    409,
    CARRIED_REKEY_STAGE_ERROR_CODES.incomplete,
    missingContainerIds,
  );
}

export function carriedRekeyStageStale(
  staleContainerIds: readonly string[],
): CarriedRekeyStageError {
  return new CarriedRekeyStageError(
    "Carried rekey stage contains stale descendant rekeys",
    409,
    CARRIED_REKEY_STAGE_ERROR_CODES.stale,
    undefined,
    staleContainerIds,
  );
}

export function toContainerMutationErrorFromStageError(
  error: CarriedRekeyStageError,
): ContainerMutationError {
  // During a rotation or policy commit, a missing stage must never masquerade
  // as a 404 on the target container or group.
  const status =
    error.status === 404 ? 409 : error.status === 402 ? 403 : error.status;
  return new ContainerMutationError(
    error.message,
    status,
    error.code !== undefined
      ? {
          code: error.code,
          error: error.message,
          ...(error.missingContainerIds === undefined
            ? {}
            : { missingContainerIds: [...error.missingContainerIds] }),
          ...(error.staleContainerIds === undefined
            ? {}
            : { staleContainerIds: [...error.staleContainerIds] }),
        }
      : undefined,
  );
}
