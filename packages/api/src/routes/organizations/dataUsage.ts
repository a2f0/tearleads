import { getOrganizationDataUsageOperation } from "@tearleads/validators/operation";
import type { OrganizationDataUsageResponse } from "@tearleads/validators/response";
import { Hono } from "hono";
import type { SessionEnv } from "../../middleware/session";
import { getOrganizationDataUsage } from "../../services/organizations/orgManager";
import { pathParamsValidator } from "../../validators/pathParams";
import {
  registerOrgParamRoute,
  respondWithOrganizationPresentationJson,
} from "./registerOrgRoute";
import type { OrganizationsRouterDeps } from "./shared";

export function createOrganizationDataUsageRoute({
  requireAuth,
  runtime,
}: OrganizationsRouterDeps) {
  const route = new Hono<SessionEnv>();

  registerOrgParamRoute(
    route,
    requireAuth,
    getOrganizationDataUsageOperation,
    pathParamsValidator(
      getOrganizationDataUsageOperation.params,
      "Invalid organizationId",
    ),
    (c, { organizationId }) =>
      respondWithOrganizationPresentationJson<OrganizationDataUsageResponse>(
        c,
        (sessionUserId) =>
          getOrganizationDataUsage(runtime, organizationId, sessionUserId),
      ),
  );

  return route;
}
