import {
  commitUserDeviceStateOperation,
  getUserDeviceChainOperation,
  getUserDeviceKeysOperation,
  operationRoutePath,
} from "@tearleads/validators/operation";
import type { UserDeviceStateErrorResponse } from "@tearleads/validators/response";
import type { Context, MiddlewareHandler } from "hono";
import { Hono } from "hono";
import type { SessionEnv } from "../../middleware/session";
import {
  commitUserDeviceState,
  getUserDeviceChain,
  getUserDeviceKeys,
  type UserDeviceSessionStore,
  UserDeviceStateNotFoundError,
  UserDeviceStateRateLimitError,
  UserDeviceStateRequestError,
} from "../../services/auth/userDeviceState";
import type { ApiServiceRuntime } from "../../services/runtime";
import { headersValidator } from "../../validators/headers";
import { jsonRequestValidator } from "../../validators/jsonRequest";
import { pathParamsValidator } from "../../validators/pathParams";
import { queryParamsValidator } from "../../validators/queryParams";
import { respondToStatusError } from "../errorResponse";
import {
  readKnownTransparencyCheckpoints,
  respondToTransparencyProofError,
} from "../transparency/checkpointHeader";

interface UserDeviceStateRouteDeps {
  readonly requireAuth: MiddlewareHandler<SessionEnv>;
  readonly runtime: ApiServiceRuntime;
  readonly sessions: UserDeviceSessionStore;
}

async function answer(
  c: Context<SessionEnv>,
  work: () => Promise<object>,
): Promise<Response> {
  try {
    return c.json(await work());
  } catch (error) {
    if (error instanceof UserDeviceStateRequestError) {
      return c.json<UserDeviceStateErrorResponse>(
        { code: error.code, error: error.message },
        error.status,
      );
    }
    if (error instanceof UserDeviceStateRateLimitError) {
      return c.json({ error: error.message }, 429);
    }
    return (
      respondToTransparencyProofError(c, error) ??
      respondToStatusError(c, error, UserDeviceStateNotFoundError)
    );
  }
}

/** A user's signed device chain: commit the next state, and read it back. */
export function createUserDeviceStateRoute({
  requireAuth,
  runtime,
  sessions,
}: UserDeviceStateRouteDeps) {
  const route = new Hono<SessionEnv>();

  route.on(
    commitUserDeviceStateOperation.method,
    operationRoutePath(commitUserDeviceStateOperation),
    requireAuth,
    headersValidator(commitUserDeviceStateOperation.headers),
    jsonRequestValidator(commitUserDeviceStateOperation.body),
    (c) =>
      answer(c, () =>
        commitUserDeviceState(
          runtime,
          sessions,
          {
            sessionDeviceId: c.get("session").deviceId ?? null,
            sessionId: c.get("session").id,
            sessionToken: c.get("sessionToken"),
            userId: c.get("session").userId,
          },
          c.req.valid("json"),
          readKnownTransparencyCheckpoints(c.req.valid("header")),
        ),
      ),
  );

  route.on(
    getUserDeviceKeysOperation.method,
    operationRoutePath(getUserDeviceKeysOperation),
    requireAuth,
    headersValidator(getUserDeviceKeysOperation.headers),
    (c) => {
      // Wrapped key material for one user: never stored by an intermediary.
      c.header("Cache-Control", "private, no-store");
      return answer(c, () =>
        getUserDeviceKeys(
          runtime,
          c.get("session").userId,
          readKnownTransparencyCheckpoints(c.req.valid("header")),
        ),
      );
    },
  );

  route.on(
    getUserDeviceChainOperation.method,
    operationRoutePath(getUserDeviceChainOperation),
    requireAuth,
    headersValidator(getUserDeviceChainOperation.headers),
    pathParamsValidator(getUserDeviceChainOperation.params),
    queryParamsValidator(getUserDeviceChainOperation.query),
    (c) =>
      answer(c, () =>
        getUserDeviceChain(
          runtime,
          c.req.valid("param").userId,
          c.req.valid("query").afterVersion ?? 0,
          readKnownTransparencyCheckpoints(c.req.valid("header")),
        ),
      ),
  );

  return route;
}
