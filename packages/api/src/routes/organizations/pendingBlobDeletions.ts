import {
  listAccessibleOrganizationPendingBlobDeletionsOperation,
  listOrganizationPendingBlobDeletionsOperation,
  operationRoutePath,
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
    route.on(
      operation.method,
      operationRoutePath(operation),
      requireAuth,
      pathParamsValidator(operation.params, "Invalid organizationId"),
      queryParamsValidator(operation.query, "Invalid query"),
      async (c) => {
        try {
          return c.json(
            await list(
              runtime,
              c.req.valid("param").organizationId,
              c.get("session").userId,
              c.req.valid("query"),
            ),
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
