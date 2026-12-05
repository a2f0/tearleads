import { z } from "zod";
import { registerJsonSchemaFragment } from "../jsonSchema";
import {
  ErrorResponseSchema,
  RootJobRunFilterSchema,
  RootJobRunResponseSchema,
  RootJobRunsResponseSchema,
  RootJobsResponseSchema,
  SessionFailureResponseSchema,
} from "../response";
import { loosePlainObject, uuidV4StringSchema } from "../schema";
import { defineJsonOperation } from "./definition";
import { rootIdentityPageLimitSchema } from "./root";

const ROOT_JOB_ID_PATTERN = "^[a-z][a-z0-9-]{0,63}$";

/** A catalog job id, such as `billing-maintenance`. */
const rootJobIdSchema = registerJsonSchemaFragment(
  z.string().regex(new RegExp(ROOT_JOB_ID_PATTERN, "u"), "Invalid job id"),
  { pattern: ROOT_JOB_ID_PATTERN, type: "string" },
);

const RootJobRunsQuerySchema = loosePlainObject({
  cursor: z.string().min(1).optional(),
  limit: rootIdentityPageLimitSchema().optional(),
  /** Only runs with this status; `failed` includes abandoned runs. */
  status: RootJobRunFilterSchema.optional(),
});
export type RootJobRunsQuery = z.infer<typeof RootJobRunsQuerySchema>;

const failureResponses = {
  401: SessionFailureResponseSchema,
  403: ErrorResponseSchema,
  500: ErrorResponseSchema,
} as const;

export const listRootJobsOperation = defineJsonOperation({
  auth: "session",
  failureResponses,
  failureStatuses: [401, 403, 500],
  id: "root.jobs.list",
  summary: "List scheduled jobs with their schedules and latest runs",
  description:
    "Lists every scheduled job the API runs, each with its steps, its UTC cron schedule and next firing, its latest run, when it last succeeded and failed, and a health verdict. Only root operators may call it, and each request is recorded in the root audit trail.",
  method: "GET",
  params: z.strictObject({}),
  path: "/root/jobs",
  responses: { 200: RootJobsResponseSchema },
});

export const listRootJobRunsOperation = defineJsonOperation({
  auth: "session",
  failureResponses: {
    400: ErrorResponseSchema,
    ...failureResponses,
    404: ErrorResponseSchema,
  },
  failureStatuses: [400, 401, 403, 404, 500],
  id: "root.jobs.runs.list",
  summary: "Page a scheduled job's runs",
  description:
    "Pages a scheduled job's recorded runs, newest first, optionally only those with one status. Successful runs are kept for 7 days and others for 30. Only root operators may call it, and each request is recorded in the root audit trail.",
  method: "GET",
  params: z.strictObject({ jobId: rootJobIdSchema }),
  path: "/root/jobs/{jobId}/runs",
  query: RootJobRunsQuerySchema,
  responses: { 200: RootJobRunsResponseSchema },
});

export const getRootJobRunOperation = defineJsonOperation({
  auth: "session",
  failureResponses: {
    400: ErrorResponseSchema,
    ...failureResponses,
    404: ErrorResponseSchema,
  },
  failureStatuses: [400, 401, 403, 404, 500],
  id: "root.jobs.runs.get",
  summary: "Read one scheduled job run with its steps and output",
  description:
    "Reads one recorded run of a scheduled job: each step's status, duration, counts, and error, and the console output its steps wrote, capped per run. Only root operators may call it, and each request is recorded in the root audit trail.",
  method: "GET",
  params: z.strictObject({ jobId: rootJobIdSchema, runId: uuidV4StringSchema }),
  path: "/root/jobs/{jobId}/runs/{runId}",
  responses: { 200: RootJobRunResponseSchema },
});
