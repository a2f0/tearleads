import {
  getRootOrganizationOperation,
  listRootOrganizationIdentitiesOperation,
  listRootOrganizationsOperation,
} from "@tearleads/validators/operation";
import type {
  RootOrganizationDetailResponse,
  RootOrganizationIdentitiesResponse,
  RootOrganizationsResponse,
} from "@tearleads/validators/response";
import {
  getOrganization,
  getOrganizationIdentities,
  listOrganizations,
  RootOrganizationError,
} from "../../services/root/organizations";
import { queryParamsValidator } from "../../validators/queryParams";
import {
  createRootRouteBuilder,
  organizationSearchAudit,
  type RootRouterDeps,
} from "./shared";

export function createRootOrganizationsRoute(deps: RootRouterDeps) {
  const { runtime } = deps;
  const root = createRootRouteBuilder(deps, RootOrganizationError);
  root.onQuery(
    listRootOrganizationsOperation,
    queryParamsValidator(listRootOrganizationsOperation.query, "Invalid query"),
    (query) => organizationSearchAudit(query.search),
    (query): Promise<RootOrganizationsResponse> =>
      listOrganizations(runtime, query),
  );
  root.onOrganizationParam(
    getRootOrganizationOperation,
    (organizationId): Promise<RootOrganizationDetailResponse> =>
      getOrganization(runtime, organizationId),
  );
  root.onOrganizationParamQuery(
    listRootOrganizationIdentitiesOperation,
    queryParamsValidator(
      listRootOrganizationIdentitiesOperation.query,
      "Invalid query",
    ),
    (organizationId, query): Promise<RootOrganizationIdentitiesResponse> =>
      getOrganizationIdentities(runtime, organizationId, query),
  );
  return root.route;
}
