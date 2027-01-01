import {
  deleteAccountOperation,
  getAccountDeletionStatusOperation,
  operationRoutePath,
} from "@tearleads/validators/operation";
import type {
  AccountDeletionStatusResponse,
  DeleteAccountErrorResponse,
  DeleteAccountResponse,
} from "@tearleads/validators/response";
import type { Context, MiddlewareHandler } from "hono";
import { Hono } from "hono";
import { readRequestIpAddress } from "../../middleware/requestIp";
import type { SessionEnv } from "../../middleware/session";
import {
  AccountDeletionError,
  type AccountDeletionServiceDeps,
  type AccountDeletionSessionStore,
  deleteAccount,
  getAccountDeletionStatus,
} from "../../services/auth/accountDeletion";
import type { ApiServiceRuntime } from "../../services/runtime";
import { jsonRequestValidator } from "../../validators/jsonRequest";

export interface AccountDeletionRouteDeps {
  readonly deps?: AccountDeletionServiceDeps | undefined;
  readonly requireAuth: MiddlewareHandler<SessionEnv>;
  readonly runtime: ApiServiceRuntime;
  readonly sessions: AccountDeletionSessionStore;
}

function accountDeletionErrorResponse(
  c: Context<SessionEnv>,
  error: AccountDeletionError,
): Response {
  const body: DeleteAccountErrorResponse = {
    code: error.code,
    error: error.message,
    ...(error.organizationIds !== undefined
      ? { organizationIds: [...error.organizationIds] }
      : {}),
  };
  return c.json<DeleteAccountErrorResponse>(body, error.status);
}

async function respondWithAccountDeletionJson<T extends object>(
  c: Context<SessionEnv>,
  work: (userId: string) => Promise<T>,
): Promise<Response> {
  try {
    return c.json<T>(await work(c.get("session").userId));
  } catch (error) {
    if (error instanceof AccountDeletionError) {
      return accountDeletionErrorResponse(c, error);
    }
    throw error;
  }
}

/** Authenticated account deletion preflight status and permanent deletion. */
export function createAccountDeletionRoute({
  deps,
  requireAuth,
  runtime,
  sessions,
}: AccountDeletionRouteDeps) {
  const route = new Hono<SessionEnv>();

  route.on(
    getAccountDeletionStatusOperation.method,
    operationRoutePath(getAccountDeletionStatusOperation),
    requireAuth,
    (c) =>
      respondWithAccountDeletionJson<AccountDeletionStatusResponse>(
        c,
        (userId) => getAccountDeletionStatus(runtime, userId, deps),
      ),
  );

  route.on(
    deleteAccountOperation.method,
    operationRoutePath(deleteAccountOperation),
    requireAuth,
    jsonRequestValidator(deleteAccountOperation.body),
    (c) =>
      respondWithAccountDeletionJson<DeleteAccountResponse>(c, (userId) =>
        deleteAccount(
          runtime,
          sessions,
          {
            sourceIpAddress: readRequestIpAddress(c),
            userId,
          },
          c.req.valid("json"),
          deps,
        ),
      ),
  );

  return route;
}
