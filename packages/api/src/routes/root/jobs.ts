import {
  getRootJobRunOperation,
  listRootJobRunsOperation,
  listRootJobsOperation,
} from "@tearleads/validators/operation";
import type {
  RootJobRunResponse,
  RootJobRunsResponse,
  RootJobsResponse,
} from "@tearleads/validators/response";
import {
  getRootJobRun,
  listRootJobRuns,
  listRootJobs,
  RootJobsError,
} from "../../services/root/jobs";
import { pathParamsValidator } from "../../validators/pathParams";
import { queryParamsValidator } from "../../validators/queryParams";
import { createRootRouteBuilder, type RootRouterDeps } from "./shared";

export function createRootJobsRoute(deps: RootRouterDeps) {
  const { runtime } = deps;
  const root = createRootRouteBuilder(deps, RootJobsError);
  root.on(
    listRootJobsOperation,
    (): Promise<RootJobsResponse> => listRootJobs(runtime),
    { errorClass: undefined },
  );
  root.onParamQuery(
    listRootJobRunsOperation,
    pathParamsValidator(listRootJobRunsOperation.params, "Invalid jobId"),
    queryParamsValidator(listRootJobRunsOperation.query, "Invalid query"),
    ({ jobId }, query) => ({
      filters: { jobId, status: query.status },
    }),
    ({ jobId }, query): Promise<RootJobRunsResponse> =>
      listRootJobRuns(runtime, jobId, query),
  );
  root.onParam(
    getRootJobRunOperation,
    pathParamsValidator(getRootJobRunOperation.params, "Invalid job run"),
    ({ jobId, runId }) => ({ filters: { jobId, runId } }),
    ({ jobId, runId }): Promise<RootJobRunResponse> =>
      getRootJobRun(runtime, jobId, runId),
  );
  return root.route;
}
