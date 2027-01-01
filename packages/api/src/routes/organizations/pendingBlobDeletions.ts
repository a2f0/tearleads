import {
  listAccessibleOrganizationPendingBlobDeletionsOperation,
  listOrganizationPendingBlobDeletionsOperation,
} from "@tearleads/validators/operation";
import { Hono } from "hono";
import type { SessionEnv } from "../../middleware/session";
import {
  listAccessibleOrganizationPendingBlobDeletions,
  listOrganizationPendingBlobDeletions,
  PendingBlobDeletionsError,
} from "../../services/blobs/pendingDeletions";
import { pathParamsValidator } from "../../validators/pathParams";
import { queryParamsValidator } from "../../validators/queryParams";
import { respondToStatusError } from "../errorResponse";
import { registerOrgParamQueryRoute } from "./registerOrgRoute";
import {
  type OrganizationsRouterDeps,
  toOrganizationPresentationErrorResponse,
} from "./shared";

export function createOrganizationPendingBlobDeletionsRoute({
  requireAuth,
  runtime,
}: OrganizationsRouterDeps) {
  const route = new Hono<SessionEnv>();
  const register = (
    operation:
      | typeof listOrganizationPendingBlobDeletionsOperation
      | typeof listAccessibleOrganizationPendingBlobDeletionsOperation,
    list: typeof listOrganizationPendingBlobDeletions,
  ) => {
    registerOrgParamQueryRoute(
      route,
      requireAuth,
      operation,
      pathParamsValidator(operation.params, "Invalid organizationId"),
      queryParamsValidator(operation.query, "Invalid query"),
      async (c, { organizationId }, query) => {
        try {
          return c.json(
            await list(runtime, organizationId, c.get("session").userId, query),
          );
        } catch (error) {
          const response = toOrganizationPresentationErrorResponse(error);
          if (response) return response;
          return respondToStatusError(c, error, PendingBlobDeletionsError);
        }
      },
    );
  };
  register(
    listOrganizationPendingBlobDeletionsOperation,
    listOrganizationPendingBlobDeletions,
  );
  register(
    listAccessibleOrganizationPendingBlobDeletionsOperation,
    listAccessibleOrganizationPendingBlobDeletions,
  );
  return route;
}
