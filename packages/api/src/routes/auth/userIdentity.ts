import {
  operationRoutePath,
  userIdentityOperation,
} from "@tearleads/validators/operation";
import {
  KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER_KEY,
  parseKnownTransparencyCheckpointsHeader,
} from "@tearleads/validators/request";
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
      const rawKnown =
        c.req.valid("header")[KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER_KEY];
      const knownCheckpoints =
        rawKnown === undefined
          ? undefined
          : (parseKnownTransparencyCheckpointsHeader(rawKnown) ?? undefined);

      try {
        return c.json<UserIdentityResponse>(
          await getUserIdentity(runtime, userId, { knownCheckpoints }),
        );
      } catch (error) {
        return respondToStatusError(c, error, GetUserIdentityError);
      }
    },
  );

  return userIdentityRoute;
}
