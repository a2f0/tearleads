import {
  listOrganizationMembershipsOperation,
  operationRoutePath,
  requestOrganizationLeaveOperation,
  updateOrganizationMembershipOperation,
  withdrawOrganizationLeaveRequestOperation,
} from "@tearleads/validators/operation";
import type {
  OrganizationMembershipResponse,
  OrganizationMembershipsResponse,
} from "@tearleads/validators/response";
import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";
import type { SessionEnv } from "../../middleware/session";
import type { PublishedRealtimeEvent } from "../../realtime/publishedRealtimeEvents";
import {
  listOrganizationMemberships,
  requestOrganizationLeave,
  updateOrganizationMembership,
  withdrawOrganizationLeaveRequest,
} from "../../services/organizations/memberships";
import type { ApiServiceRuntime } from "../../services/runtime";
import { publishBestEffort } from "../../utils/publishBestEffort";
import { jsonRequestValidator } from "../../validators/jsonRequest";
import { pathParamsValidator } from "../../validators/pathParams";
import {
  registerOrgJsonParamRoute,
  registerOrgParamRoute,
} from "./registerOrgRoute";
import { toOrganizationManagerErrorResponse } from "./shared";

interface OrganizationMembershipsRouteDeps {
  readonly publish: (event: PublishedRealtimeEvent) => Promise<void>;
  readonly requireAuth: MiddlewareHandler<SessionEnv>;
  readonly runtime: ApiServiceRuntime;
}

/**
 * The session user's own conduit to each organization they belong to. Every
 * handler reads or writes only the caller's rows, so no organization role is
 * required. A change wakes the user's other clients with a user-scoped hint;
 * the write is already committed, so publishing is best-effort.
 */
export function createOrganizationMembershipsRoute({
  publish,
  requireAuth,
  runtime,
}: OrganizationMembershipsRouteDeps) {
  const route = new Hono<SessionEnv>();

  route.on(
    listOrganizationMembershipsOperation.method,
    operationRoutePath(listOrganizationMembershipsOperation),
    requireAuth,
    async (c) => {
      c.header("Cache-Control", "private, no-store");
      return c.json<OrganizationMembershipsResponse>(
        await listOrganizationMemberships(runtime, c.get("session").userId),
      );
    },
  );

  const registerMembershipJsonRoute = <TBody>(
    operation:
      | typeof updateOrganizationMembershipOperation
      | typeof requestOrganizationLeaveOperation,
    bodyValidator: Parameters<
      typeof registerOrgJsonParamRoute<
        { readonly organizationId: string },
        TBody
      >
    >[3],
    paramError: string,
    change: (
      organizationId: string,
      userId: string,
      body: TBody,
    ) => Promise<OrganizationMembershipResponse>,
  ) =>
    registerOrgJsonParamRoute(
      route,
      requireAuth,
      operation,
      bodyValidator,
      pathParamsValidator(operation.params, paramError),
      (c, { organizationId }, body) => {
        const userId = c.get("session").userId;
        return respondWithMembership(publish, userId, () =>
          change(organizationId, userId, body),
        );
      },
    );

  registerMembershipJsonRoute(
    updateOrganizationMembershipOperation,
    jsonRequestValidator(updateOrganizationMembershipOperation.body),
    "Invalid organization membership route",
    (organizationId, userId, body) =>
      updateOrganizationMembership(runtime, organizationId, userId, body),
  );

  registerMembershipJsonRoute(
    requestOrganizationLeaveOperation,
    jsonRequestValidator(requestOrganizationLeaveOperation.body),
    "Invalid organization leave request route",
    (organizationId, userId, body) =>
      requestOrganizationLeave(runtime, organizationId, userId, body),
  );

  registerOrgParamRoute(
    route,
    requireAuth,
    withdrawOrganizationLeaveRequestOperation,
    pathParamsValidator(
      withdrawOrganizationLeaveRequestOperation.params,
      "Invalid organization leave request route",
    ),
    (c, { organizationId }) => {
      const userId = c.get("session").userId;
      return respondWithMembership(publish, userId, () =>
        withdrawOrganizationLeaveRequest(runtime, organizationId, userId),
      );
    },
  );

  return route;
}

// Runs one change to the caller's own membership, then wakes their other
// clients. The change is committed before publishing, so a broker failure
// cannot fail the request.
async function respondWithMembership(
  publish: OrganizationMembershipsRouteDeps["publish"],
  userId: string,
  change: () => Promise<OrganizationMembershipResponse>,
): Promise<Response> {
  try {
    const membership = await change();
    await publishBestEffort(
      publish,
      { type: "organization_memberships_changed", userId },
      "organization memberships notification",
    );
    return Response.json(membership satisfies OrganizationMembershipResponse);
  } catch (error) {
    const response = toOrganizationManagerErrorResponse(error);
    if (response) {
      return response;
    }
    throw error;
  }
}
