import {
  createOrganizationOperation,
  operationRoutePath,
} from "@tearleads/validators/operation";
import type { CreateOrganizationResponse } from "@tearleads/validators/response";
import { Hono } from "hono";
import type { SessionEnv } from "../../middleware/session";
import {
  createOrganization,
  OrganizationProvisioningError,
} from "../../services/organizations/createOrganization";
import { headersValidator } from "../../validators/headers";
import { jsonRequestValidator } from "../../validators/jsonRequest";
import { respondToStatusError } from "../errorResponse";
import {
  readKnownTransparencyCheckpoints,
  respondToTransparencyProofError,
} from "../transparency/checkpointHeader";
import type { OrganizationsRouterDeps } from "./shared";

export function createOrganizationCreateRoute({
  requireAuth,
  runtime,
}: OrganizationsRouterDeps) {
  const route = new Hono<SessionEnv>();

  route.on(
    createOrganizationOperation.method,
    operationRoutePath(createOrganizationOperation),
    requireAuth,
    headersValidator(createOrganizationOperation.headers),
    jsonRequestValidator(createOrganizationOperation.body),
    async (c) => {
      const session = c.get("session");
      try {
        return c.json<CreateOrganizationResponse>(
          await createOrganization(
            runtime,
            session.userId,
            session.id,
            c.req.valid("json"),
            c.req.url,
            readKnownTransparencyCheckpoints(c.req.valid("header")),
          ),
        );
      } catch (error) {
        const proofResponse = respondToTransparencyProofError(c, error);
        if (proofResponse) return proofResponse;
        if (error instanceof OrganizationProvisioningError && error.code) {
          return c.json(
            { code: error.code, error: error.message },
            error.status,
          );
        }
        return respondToStatusError(c, error, OrganizationProvisioningError, {
          status: 410,
          code: "organization_creation_purged",
        });
      }
    },
  );

  return route;
}
