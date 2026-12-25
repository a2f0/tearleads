import type { BillingErrorCode } from "@tearleads/validators/billing";
import {
  ORGANIZATION_READ_MODEL_ERROR_CODES,
  type OrganizationReadModelErrorCode,
  USER_KEY_EPOCH_STALE_ERROR_CODE,
} from "@tearleads/validators/response";
import type { PrincipalPolicyError } from "../principals/shared";

type OrganizationManagerErrorStatus = 400 | 403 | 404 | 409 | 500 | 503;

export class OrganizationManagerError extends Error {
  constructor(
    message: string,
    readonly status: OrganizationManagerErrorStatus,
    readonly code?: BillingErrorCode | typeof USER_KEY_EPOCH_STALE_ERROR_CODE,
    /** Whose keys are newer than those that a policy was wrapped for. */
    readonly userIds?: readonly string[] | undefined,
  ) {
    super(message);
  }
}

/** The failure of a group change, without the details that only a commit has. */
export function organizationManagerErrorFromPolicy(
  error: PrincipalPolicyError,
): OrganizationManagerError {
  return error.userIds
    ? new OrganizationManagerError(
        error.message,
        error.status,
        USER_KEY_EPOCH_STALE_ERROR_CODE,
        error.userIds,
      )
    : new OrganizationManagerError(error.message, error.status);
}

export class OrganizationReadModelCursorError extends Error {
  readonly code: OrganizationReadModelErrorCode =
    ORGANIZATION_READ_MODEL_ERROR_CODES.cursorInvalid;
  readonly status = 400;
}
