import type { ApiClient, RequestResult } from "@tearleads/api-client";
import type { DeleteAccountRequest } from "@tearleads/validators/request";
import {
  type AccountDeleteErrorCode,
  AccountDeleteErrorCodeSchema,
  type AccountDeletionBlockingOrganizationResponse,
  type AccountDeletionPersonalBillingResponse,
  type AccountDeletionStatusResponse,
  type DeleteAccountResponse,
} from "@tearleads/validators/response";

export type AccountDeletionBlockingOrganization =
  AccountDeletionBlockingOrganizationResponse;

export type AccountDeletionPersonalBilling =
  AccountDeletionPersonalBillingResponse;

export type AccountDeletionStatus = AccountDeletionStatusResponse;

export type DeleteAccountResult = DeleteAccountResponse;

export interface DeleteAccountInput {
  readonly acknowledgeActiveNativeSubscription?: boolean | undefined;
  readonly twoFactor?:
    | {
        readonly code: string;
        readonly method: "recovery_code" | "totp";
        readonly rememberDevice?: boolean | undefined;
      }
    | undefined;
}

export class AccountDeletionRequestError extends Error {
  override readonly name = "AccountDeletionRequestError";

  constructor(
    message: string,
    readonly code: AccountDeleteErrorCode | null,
    readonly status: number | null,
    readonly organizationIds?: readonly string[] | undefined,
  ) {
    super(message);
  }
}

type AccountDeletionApi = Pick<
  ApiClient,
  "deleteAccountResult" | "getAccountDeletionStatusResult"
>;

function parseAccountDeleteErrorCode(
  code: string | undefined,
): AccountDeleteErrorCode | null {
  if (!code) return null;
  const parsed = AccountDeleteErrorCodeSchema.safeParse(code);
  return parsed.success ? parsed.data : null;
}

function unwrapAccountDeletionResult<T>(result: RequestResult<T>): T {
  if (result.ok) {
    return result.data;
  }
  throw new AccountDeletionRequestError(
    result.message,
    parseAccountDeleteErrorCode(result.code),
    result.status,
    result.blockingOrganizationIds,
  );
}

function toDeleteAccountRequest(
  input: DeleteAccountInput | undefined,
): DeleteAccountRequest {
  if (!input) {
    return {};
  }
  return {
    ...(input.acknowledgeActiveNativeSubscription !== undefined
      ? {
          acknowledgeActiveNativeSubscription:
            input.acknowledgeActiveNativeSubscription,
        }
      : {}),
    ...(input.twoFactor !== undefined
      ? {
          twoFactor: {
            code: input.twoFactor.code,
            method: input.twoFactor.method,
            rememberDevice: input.twoFactor.rememberDevice ?? false,
          },
        }
      : {}),
  };
}

export async function requestAccountDeletionStatus(
  api: Pick<AccountDeletionApi, "getAccountDeletionStatusResult">,
): Promise<AccountDeletionStatus> {
  return unwrapAccountDeletionResult(
    await api.getAccountDeletionStatusResult(),
  );
}

export async function requestDeleteAccount(
  api: Pick<AccountDeletionApi, "deleteAccountResult">,
  input?: DeleteAccountInput,
): Promise<DeleteAccountResult> {
  return unwrapAccountDeletionResult(
    await api.deleteAccountResult(toDeleteAccountRequest(input)),
  );
}

export interface AccountDeletionSessionFacade {
  readonly session: {
    getAccountDeletionStatus(): Promise<AccountDeletionStatus>;
    deleteAccount(input?: DeleteAccountInput): Promise<DeleteAccountResult>;
  };
}

/** Preflight status for deleting the signed-in user's account. */
export function getAccountDeletionStatus(
  tearleads: AccountDeletionSessionFacade,
): Promise<AccountDeletionStatus> {
  return tearleads.session.getAccountDeletionStatus();
}

/**
 * Permanently deletes the signed-in user's account and clears local auth.
 *
 * Engine-backed hosts should use `deleteAccount` from
 * `@tearleads/client-sdk/engine-workflows` with `options.client` so the Rust
 * engine sync session is also stopped cleanly.
 */
export function deleteAccount(
  tearleads: AccountDeletionSessionFacade,
  input?: DeleteAccountInput,
): Promise<DeleteAccountResult> {
  return tearleads.session.deleteAccount(input);
}
