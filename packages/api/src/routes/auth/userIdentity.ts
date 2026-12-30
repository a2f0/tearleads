import {
  operationRoutePath,
  userIdentityOperation,
} from "@tearleads/validators/operation";
import type { UserIdentityResponse } from "@tearleads/validators/response";
import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";
import type { SessionEnv } from "../../middleware/session";
import {
  GetUserIdentityError,
  getUserIdentity,
} from "../../services/auth/getUserIdentity";
import type { ApiServiceRuntime } from "../../services/runtime";
import { headersValidator } from "../../validators/headers";
import { pathParamsValidator } from "../../validators/pathParams";
import { respondToStatusError } from "../errorResponse";
import {
  readKnownTransparencyCheckpoints,
  respondToTransparencyProofError,
} from "../transparency/checkpointHeader";

interface UserIdentityRouteDeps {
  readonly requireAuth: MiddlewareHandler<SessionEnv>;
  readonly runtime: ApiServiceRuntime;
}

export function createUserIdentityRoute({
  requireAuth,
  runtime,
}: UserIdentityRouteDeps) {
  const userIdentityRoute = new Hono();

  userIdentityRoute.on(
    userIdentityOperation.method,
    operationRoutePath(userIdentityOperation),
    requireAuth,
    pathParamsValidator(userIdentityOperation.params),
    headersValidator(userIdentityOperation.headers),
    async (c) => {
      const { userId } = c.req.valid("param");
      const knownCheckpoints = readKnownTransparencyCheckpoints(
        c.req.valid("header"),
      );

      try {
        return c.json<UserIdentityResponse>(
          await getUserIdentity(runtime, userId, { knownCheckpoints }),
        );
      } catch (error) {
        return (
          respondToTransparencyProofError(c, error) ??
          respondToStatusError(c, error, GetUserIdentityError)
        );
      }
    },
  );

  return userIdentityRoute;
}
