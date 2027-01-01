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
import { readKnownTransparencyCheckpoints } from "../transparency/checkpointHeader";
import { respondWithOrganizationGroupMutationJson } from "./registerOrgRoute";
import type { OrganizationsRouterDeps } from "./shared";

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
    (c) =>
      respondWithOrganizationGroupMutationJson<CreateOrganizationGroupResponse>(
        c,
        (sessionUserId) =>
          createOrganizationGroup(
            runtime,
            c.req.valid("param").organizationId,
            sessionUserId,
            c.req.valid("json"),
            c.req.url,
            c.req.valid("query").readModelCursor,
            readKnownTransparencyCheckpoints(c.req.valid("header")),
          ),
      ),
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
    (c) => {
      const { groupId, organizationId } = c.req.valid("param");
      return respondWithOrganizationGroupMutationJson<DeleteOrganizationGroupResponse>(
        c,
        (sessionUserId) =>
          deleteOrganizationGroup(
            runtime,
            organizationId,
            groupId,
            sessionUserId,
            c.req.valid("json"),
            c.req.url,
            readKnownTransparencyCheckpoints(c.req.valid("header")),
          ),
      );
    },
  );

  return route;
}
