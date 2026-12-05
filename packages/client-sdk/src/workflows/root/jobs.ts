import type { RequestResult } from "@tearleads/api-client";
import type { RootJobRunsQuery } from "@tearleads/validators/operation";
import type {
  RootJobResponse,
  RootJobRunResponse,
  RootJobRunSummaryResponse,
  RootJobRunsResponse,
  RootJobsResponse,
} from "@tearleads/validators/response";
import { type RootRequestOutcome, toOutcome } from "./identities";

/** A scheduled job with its schedule, steps, latest run, and health. */
export type RootJob = RootJobResponse;

/** Every scheduled job the API runs. */
export type RootJobs = RootJobsResponse;

/** One recorded run of a job, without its steps or output. */
export type RootJobRunSummary = RootJobRunSummaryResponse;

/** One run with each step's result and its captured console output. */
export type RootJobRun = RootJobRunResponse;

/** A page of a job's runs, newest first. */
export type RootJobRunsPage = RootJobRunsResponse;

/** Paging and, optionally, the one status to list. */
export type RootJobRunsQueryInput = RootJobRunsQuery;

export interface RootJobsApi {
  listRootJobsResult(): Promise<RequestResult<RootJobsResponse>>;
  listRootJobRunsResult(
    jobId: string,
    query?: RootJobRunsQuery,
  ): Promise<RequestResult<RootJobRunsResponse>>;
  getRootJobRunResult(
    jobId: string,
    runId: string,
  ): Promise<RequestResult<RootJobRunResponse>>;
}

export async function listRootJobs(
  api: RootJobsApi,
): Promise<RootRequestOutcome<RootJobs>> {
  return toOutcome(await api.listRootJobsResult());
}

export async function listRootJobRuns(
  api: RootJobsApi,
  jobId: string,
  query: RootJobRunsQueryInput = {},
): Promise<RootRequestOutcome<RootJobRunsPage>> {
  return toOutcome(await api.listRootJobRunsResult(jobId, query));
}

export async function loadRootJobRun(
  api: RootJobsApi,
  jobId: string,
  runId: string,
): Promise<RootRequestOutcome<RootJobRun>> {
  return toOutcome(await api.getRootJobRunResult(jobId, runId));
}
