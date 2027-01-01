import {
  getRootOrganizationDataUsageOperation,
  listRootDataUsageReportOperation,
} from "@tearleads/validators/operation";
import type {
  OrganizationDataUsageResponse,
  RootDataUsageReportResponse,
} from "@tearleads/validators/response";
import {
  getOrganizationDataUsage,
  listDataUsageReport,
} from "../../services/root/dataUsage";
import { RootOrganizationError } from "../../services/root/organizations";
import { queryParamsValidator } from "../../validators/queryParams";
import {
  createRootRouteBuilder,
  organizationSearchAudit,
  type RootRouterDeps,
} from "./shared";

export function createRootDataUsageRoute(deps: RootRouterDeps) {
  const { runtime } = deps;
  const root = createRootRouteBuilder(deps, RootOrganizationError);
  root.onOrganizationParam(
    getRootOrganizationDataUsageOperation,
    (organizationId): Promise<OrganizationDataUsageResponse> =>
      getOrganizationDataUsage(runtime, organizationId),
  );
  root.onQuery(
    listRootDataUsageReportOperation,
    queryParamsValidator(
      listRootDataUsageReportOperation.query,
      "Invalid query",
    ),
    (query) => organizationSearchAudit(query.search),
    (query): Promise<RootDataUsageReportResponse> =>
      listDataUsageReport(runtime, query),
  );
  return root.route;
}
