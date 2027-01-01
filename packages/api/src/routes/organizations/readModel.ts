import { getOrganizationReadModelOperation } from "@tearleads/validators/operation";
import type { OrganizationReadModelResponse } from "@tearleads/validators/response";
import { Hono } from "hono";
import type { SessionEnv } from "../../middleware/session";
import { getOrganizationReadModel } from "../../services/organizations/orgManager";
import { pathParamsValidator } from "../../validators/pathParams";
import { queryParamsValidator } from "../../validators/queryParams";
import {
  registerOrgParamQueryRoute,
  respondWithOrganizationPresentationJson,
} from "./registerOrgRoute";
import type { OrganizationsRouterDeps } from "./shared";

export function createOrganizationReadModelRoute({
  requireAuth,
  runtime,
}: OrganizationsRouterDeps) {
  const route = new Hono<SessionEnv>();

  registerOrgParamQueryRoute(
    route,
    requireAuth,
    getOrganizationReadModelOperation,
    pathParamsValidator(
      getOrganizationReadModelOperation.params,
      "Invalid organizationId",
    ),
    queryParamsValidator(getOrganizationReadModelOperation.query),
    (c, { organizationId }, { cursor }) => {
      c.header("Cache-Control", "private, no-store");
      return respondWithOrganizationPresentationJson<OrganizationReadModelResponse>(
        c,
        (sessionUserId) =>
          getOrganizationReadModel(
            runtime,
            organizationId,
            sessionUserId,
            cursor,
          ),
      );
    },
  );

  return route;
}
