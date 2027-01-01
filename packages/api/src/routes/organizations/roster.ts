import {
  updateOrganizationRosterEntryOperation,
  updateOrganizationRosterTwoFactorOperation,
} from "@tearleads/validators/operation";
import type { OrganizationDirectoryUserResponse } from "@tearleads/validators/response";
import { Hono } from "hono";
import type { SessionEnv } from "../../middleware/session";
import {
  updateOrganizationRosterEntry,
  updateOrganizationRosterTwoFactor,
} from "../../services/organizations/orgManager";
import { jsonRequestValidator } from "../../validators/jsonRequest";
import { pathParamsValidator } from "../../validators/pathParams";
import {
  registerOrgJsonParamRoute,
  respondWithOrganizationJson,
} from "./registerOrgRoute";
import type { OrganizationRosterRouteDeps } from "./shared";

export function createOrganizationRosterRoute({
  requireAuth,
  runtime,
  sessions,
}: OrganizationRosterRouteDeps) {
  const route = new Hono<SessionEnv>();
  const registerRosterRoute = <TBody>(
    operation:
      | typeof updateOrganizationRosterEntryOperation
      | typeof updateOrganizationRosterTwoFactorOperation,
    bodyValidator: Parameters<
      typeof registerOrgJsonParamRoute<
        { readonly organizationId: string; readonly userId: string },
        TBody
      >
    >[3],
    handle: (
      params: { readonly organizationId: string; readonly userId: string },
      sessionUserId: string,
      body: TBody,
    ) => Promise<OrganizationDirectoryUserResponse>,
  ) =>
    registerOrgJsonParamRoute(
      route,
      requireAuth,
      operation,
      bodyValidator,
      pathParamsValidator(operation.params, "Invalid roster route"),
      (c, params, body) =>
        respondWithOrganizationJson<OrganizationDirectoryUserResponse>(
          c,
          (sessionUserId) => handle(params, sessionUserId, body),
        ),
    );

  registerRosterRoute(
    updateOrganizationRosterEntryOperation,
    jsonRequestValidator(updateOrganizationRosterEntryOperation.body),
    ({ organizationId, userId }, sessionUserId, body) =>
      updateOrganizationRosterEntry(
        runtime,
        organizationId,
        userId,
        sessionUserId,
        body,
      ),
  );

  registerRosterRoute(
    updateOrganizationRosterTwoFactorOperation,
    jsonRequestValidator(updateOrganizationRosterTwoFactorOperation.body),
    ({ organizationId, userId }, sessionUserId, request) =>
      updateOrganizationRosterTwoFactor(runtime, sessions, {
        organizationId,
        request,
        sessionUserId,
        userId,
      }),
  );

  return route;
}
