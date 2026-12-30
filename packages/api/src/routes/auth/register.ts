import {
  operationRoutePath,
  registerOperation,
} from "@tearleads/validators/operation";
import type { RegistrationResponse } from "@tearleads/validators/response";
import { Hono } from "hono";
import { readRequestIpAddress } from "../../middleware/requestIp";
import type { SessionEnv } from "../../middleware/session";
import {
  isDuplicateRegistrationFingerprintError,
  LegalTermsOutdatedError,
  RegistrationError,
  registerUser,
} from "../../services/auth/registration";
import type { ApiServiceRuntime } from "../../services/runtime";
import { headersValidator } from "../../validators/headers";
import { jsonRequestValidator } from "../../validators/jsonRequest";
import { respondToStatusError } from "../errorResponse";
import {
  readKnownTransparencyCheckpoints,
  respondToTransparencyProofError,
} from "../transparency/checkpointHeader";

export function createRegisterRoute(runtime: ApiServiceRuntime) {
  const registerRoute = new Hono<SessionEnv>();

  registerRoute.on(
    registerOperation.method,
    operationRoutePath(registerOperation),
    headersValidator(registerOperation.headers),
    jsonRequestValidator(registerOperation.body),
    async (c) => {
      try {
        return c.json<RegistrationResponse>(
          await registerUser(runtime, c.req.valid("json"), {
            knownCheckpoints: readKnownTransparencyCheckpoints(
              c.req.valid("header"),
            ),
            sourceIpAddress: readRequestIpAddress(c),
            requestUrl: c.req.url,
          }),
        );
      } catch (error) {
        const proofResponse = respondToTransparencyProofError(c, error);
        if (proofResponse) return proofResponse;
        if (isDuplicateRegistrationFingerprintError(error)) {
          return c.json({ error: "Key already exists, try logging in" }, 409);
        }
        if (error instanceof LegalTermsOutdatedError) {
          return c.json({ code: error.code, error: error.message }, 409);
        }

        return respondToStatusError(c, error, RegistrationError);
      }
    },
  );

  return registerRoute;
}
