import { listRootPendingBlobDeletionsOperation } from "@tearleads/validators/operation";
import type { PendingBlobDeletionsResponse } from "@tearleads/validators/response";
import {
  listRootPendingBlobDeletions,
  PendingBlobDeletionsError,
} from "../../services/blobs/pendingDeletions";
import { queryParamsValidator } from "../../validators/queryParams";
import { createRootRouteBuilder, type RootRouterDeps } from "./shared";

export function createRootPendingBlobDeletionsRoute(deps: RootRouterDeps) {
  const { runtime } = deps;
  const root = createRootRouteBuilder(deps, PendingBlobDeletionsError);
  root.onQuery(
    listRootPendingBlobDeletionsOperation,
    queryParamsValidator(
      listRootPendingBlobDeletionsOperation.query,
      "Invalid query",
    ),
    (query) => ({
      filters: { organizationId: query.organizationId },
      ...(query.organizationId === undefined
        ? {}
        : { targetOrganizationId: query.organizationId }),
    }),
    (query): Promise<PendingBlobDeletionsResponse> =>
      listRootPendingBlobDeletions(runtime, query),
  );
  return root.route;
}
