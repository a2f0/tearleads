import {
  createOrganizationGroupOperation,
  deleteOrganizationGroupOperation,
  operationRoutePath,
} from "@tearleads/validators/operation";
import type {
  CreateOrganizationGroupResponse,
  DeleteOrganizationGroupResponse,
} from "@tearleads/validators/response";
import { Hono } from "hono";
import type { SessionEnv } from "../../middleware/session";
import {
  createOrganizationGroup,
  deleteOrganizationGroup,
} from "../../services/organizations/orgManager";
import { headersValidator } from "../../validators/headers";
import { jsonRequestValidator } from "../../validators/jsonRequest";
import { pathParamsValidator } from "../../validators/pathParams";
import { queryParamsValidator } from "../../validators/queryParams";
import { toPrincipalHistoryPreparationResponse } from "../principals/preparationResponse";
import {
  readKnownTransparencyCheckpoints,
  respondToTransparencyProofError,
} from "../transparency/checkpointHeader";
import {
  type OrganizationsRouterDeps,
  toOrganizationManagerErrorResponse,
} from "./shared";

export function createOrganizationMutationsRoute({
  requireAuth,
  runtime,
}: OrganizationsRouterDeps) {
  const route = new Hono<SessionEnv>();

  route.on(
    createOrganizationGroupOperation.method,
    operationRoutePath(createOrganizationGroupOperation),
    requireAuth,
    headersValidator(createOrganizationGroupOperation.headers),
    jsonRequestValidator(createOrganizationGroupOperation.body),
    pathParamsValidator(
      createOrganizationGroupOperation.params,
      "Invalid organizationId",
    ),
    queryParamsValidator(createOrganizationGroupOperation.query),
    async (c) => {
      const { organizationId } = c.req.valid("param");

      try {
        return c.json<CreateOrganizationGroupResponse>(
          await createOrganizationGroup(
            runtime,
            organizationId,
            c.get("session").userId,
            c.req.valid("json"),
            c.req.url,
            c.req.valid("query").readModelCursor,
            readKnownTransparencyCheckpoints(c.req.valid("header")),
          ),
        );
      } catch (error) {
        const response =
          respondToTransparencyProofError(c, error) ??
          toPrincipalHistoryPreparationResponse(error) ??
          toOrganizationManagerErrorResponse(error);
        if (response) {
          return response;
        }

        throw error;
      }
    },
  );

  route.on(
    deleteOrganizationGroupOperation.method,
    operationRoutePath(deleteOrganizationGroupOperation),
    requireAuth,
    headersValidator(deleteOrganizationGroupOperation.headers),
    pathParamsValidator(
      deleteOrganizationGroupOperation.params,
      "Invalid organization group route",
    ),
    jsonRequestValidator(deleteOrganizationGroupOperation.body),
    async (c) => {
      const { groupId, organizationId } = c.req.valid("param");

      try {
        return c.json<DeleteOrganizationGroupResponse>(
          await deleteOrganizationGroup(
            runtime,
            organizationId,
            groupId,
            c.get("session").userId,
            c.req.valid("json"),
            c.req.url,
            readKnownTransparencyCheckpoints(c.req.valid("header")),
          ),
        );
      } catch (error) {
        const response =
          respondToTransparencyProofError(c, error) ??
          toPrincipalHistoryPreparationResponse(error) ??
          toOrganizationManagerErrorResponse(error);
        if (response) {
          return response;
        }

        throw error;
      }
    },
  );

  return route;
}
