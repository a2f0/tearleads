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
    async (c) => {
      const session = c.get("session");
      try {
        const status = await getAccountDeletionStatus(
          runtime,
          session.userId,
          deps,
        );
        return c.json<AccountDeletionStatusResponse>(status);
      } catch (error) {
        if (error instanceof AccountDeletionError) {
          return accountDeletionErrorResponse(c, error);
        }
        throw error;
      }
    },
  );

  route.on(
    deleteAccountOperation.method,
    operationRoutePath(deleteAccountOperation),
    requireAuth,
    jsonRequestValidator(deleteAccountOperation.body),
    async (c) => {
      const session = c.get("session");
      try {
        const result = await deleteAccount(
          runtime,
          sessions,
          {
            sourceIpAddress: readRequestIpAddress(c),
            userId: session.userId,
          },
          c.req.valid("json"),
          deps,
        );
        return c.json<DeleteAccountResponse>(result);
      } catch (error) {
        if (error instanceof AccountDeletionError) {
          return accountDeletionErrorResponse(c, error);
        }
        throw error;
      }
    },
  );

  return route;
}
