import {
  getRootJobRunOperation,
  listRootJobRunsOperation,
  listRootJobsOperation,
  operationRoutePath,
} from "@tearleads/validators/operation";
import type {
  RootJobRunResponse,
  RootJobRunsResponse,
  RootJobsResponse,
} from "@tearleads/validators/response";
import { Hono } from "hono";
import type { SessionEnv } from "../../middleware/session";
import {
  getRootJobRun,
  listRootJobRuns,
  listRootJobs,
  RootJobsError,
} from "../../services/root/jobs";
import { pathParamsValidator } from "../../validators/pathParams";
import { queryParamsValidator } from "../../validators/queryParams";
import { respondToStatusError } from "../errorResponse";
import { auditRootRequest, type RootRouterDeps } from "./shared";

export function createRootJobsRoute({
  requireAuth,
  requireRoot,
  runtime,
}: RootRouterDeps) {
  const route = new Hono<SessionEnv>();
  route.on(
    listRootJobsOperation.method,
    operationRoutePath(listRootJobsOperation),
    requireAuth,
    requireRoot,
    async (c) => {
      await auditRootRequest(c, runtime, { action: listRootJobsOperation.id });
      return c.json<RootJobsResponse>(await listRootJobs(runtime));
    },
  );
  route.on(
    listRootJobRunsOperation.method,
    operationRoutePath(listRootJobRunsOperation),
    requireAuth,
    requireRoot,
    pathParamsValidator(listRootJobRunsOperation.params, "Invalid jobId"),
    queryParamsValidator(listRootJobRunsOperation.query, "Invalid query"),
    async (c) => {
      try {
        const { jobId } = c.req.valid("param");
        const query = c.req.valid("query");
        await auditRootRequest(c, runtime, {
          action: listRootJobRunsOperation.id,
          filters: { jobId, status: query.status },
        });
        return c.json<RootJobRunsResponse>(
          await listRootJobRuns(runtime, jobId, query),
        );
      } catch (error) {
        return respondToStatusError(c, error, RootJobsError);
      }
    },
  );
  route.on(
    getRootJobRunOperation.method,
    operationRoutePath(getRootJobRunOperation),
    requireAuth,
    requireRoot,
    pathParamsValidator(getRootJobRunOperation.params, "Invalid job run"),
    async (c) => {
      try {
        const { jobId, runId } = c.req.valid("param");
        await auditRootRequest(c, runtime, {
          action: getRootJobRunOperation.id,
          filters: { jobId, runId },
        });
        return c.json<RootJobRunResponse>(
          await getRootJobRun(runtime, jobId, runId),
        );
      } catch (error) {
        return respondToStatusError(c, error, RootJobsError);
      }
    },
  );
  return route;
}
