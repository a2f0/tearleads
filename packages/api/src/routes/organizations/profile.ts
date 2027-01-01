import { updateOrganizationProfileOperation } from "@tearleads/validators/operation";
import type { OrganizationProfileResponse } from "@tearleads/validators/response";
import { Hono } from "hono";
import type { SessionEnv } from "../../middleware/session";
import { updateOrganizationProfile } from "../../services/organizations/orgManager";
import { jsonRequestValidator } from "../../validators/jsonRequest";
import { pathParamsValidator } from "../../validators/pathParams";
import {
  registerOrgJsonParamRoute,
  respondWithOrganizationJson,
} from "./registerOrgRoute";
import type { OrganizationsRouterDeps } from "./shared";

export function createOrganizationProfileRoute({
  requireAuth,
  runtime,
}: OrganizationsRouterDeps) {
  const route = new Hono<SessionEnv>();

  registerOrgJsonParamRoute(
    route,
    requireAuth,
    updateOrganizationProfileOperation,
    jsonRequestValidator(updateOrganizationProfileOperation.body),
    pathParamsValidator(
      updateOrganizationProfileOperation.params,
      "Invalid organizationId",
    ),
    (c, { organizationId }, body) =>
      respondWithOrganizationJson<OrganizationProfileResponse>(
        c,
        (sessionUserId) =>
          updateOrganizationProfile(
            runtime,
            organizationId,
            sessionUserId,
            body,
          ),
      ),
  );

  return route;
}
