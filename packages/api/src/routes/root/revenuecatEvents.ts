import {
  listRootOrganizationRevenuecatEventsOperation,
  listRootRevenuecatEventsReportOperation,
} from "@tearleads/validators/operation";
import type {
  RootOrganizationRevenuecatEventsResponse,
  RootRevenuecatEventsReportResponse,
} from "@tearleads/validators/response";
import { RootOrganizationError } from "../../services/root/organizations";
import {
  listOrganizationRevenuecatEvents,
  listRevenuecatEventsReport,
} from "../../services/root/revenuecatEvents";
import { queryParamsValidator } from "../../validators/queryParams";
import { createRootRouteBuilder, type RootRouterDeps } from "./shared";

export function createRootRevenuecatEventsRoute(deps: RootRouterDeps) {
  const { runtime } = deps;
  const root = createRootRouteBuilder(deps, RootOrganizationError);
  root.onOrganizationParamQuery(
    listRootOrganizationRevenuecatEventsOperation,
    queryParamsValidator(
      listRootOrganizationRevenuecatEventsOperation.query,
      "Invalid query",
    ),
    (
      organizationId,
      query,
    ): Promise<RootOrganizationRevenuecatEventsResponse> =>
      listOrganizationRevenuecatEvents(runtime, organizationId, query),
  );
  root.onQuery(
    listRootRevenuecatEventsReportOperation,
    queryParamsValidator(
      listRootRevenuecatEventsReportOperation.query,
      "Invalid query",
    ),
    (query) => ({ filters: { disposition: query.disposition } }),
    (query): Promise<RootRevenuecatEventsReportResponse> =>
      listRevenuecatEventsReport(runtime, query),
  );
  return root.route;
}
