import type {
  RootJobRunResponse,
  RootJobRunSummaryResponse,
  RootJobsResponse,
} from "@tearleads/validators/response";
import { HttpResponse, http } from "msw";

const ROOT_TEST_FAILED_RUN_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ROOT_TEST_SUCCEEDED_RUN_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

const failedRun: RootJobRunSummaryResponse = {
  durationMs: 2_400,
  error: "Steps failed: blobGarbageCollection",
  failedSteps: ["blobGarbageCollection"],
  finishedAt: "2026-12-04T11:00:02.400Z",
  id: ROOT_TEST_FAILED_RUN_ID,
  jobId: "storage-maintenance",
  scheduledAt: "2026-12-04T11:00:00.000Z",
  startedAt: "2026-12-04T11:00:00.000Z",
  status: "failed",
};

const succeededRun: RootJobRunSummaryResponse = {
  ...failedRun,
  durationMs: 850,
  error: null,
  failedSteps: [],
  finishedAt: "2026-12-04T10:00:00.850Z",
  id: ROOT_TEST_SUCCEEDED_RUN_ID,
  scheduledAt: "2026-12-04T10:00:00.000Z",
  startedAt: "2026-12-04T10:00:00.000Z",
  status: "succeeded",
};

const ROOT_TEST_JOBS: RootJobsResponse = {
  generatedAt: "2026-12-04T11:30:00.000Z",
  jobs: [
    {
      description: "Ends free trials and pushes seat counts to Stripe.",
      health: "late",
      id: "billing-maintenance",
      lastFailedAt: null,
      lastRun: null,
      lastSucceededAt: null,
      name: "Billing maintenance",
      schedule: {
        cron: "* * * * *",
        description: "Every minute",
        nextRunAt: "2026-12-04T11:31:00.000Z",
        previousRunAt: "2026-12-04T11:30:00.000Z",
        timezone: "UTC",
      },
      steps: [
        {
          description: "Ends trials.",
          label: "Trial expiry",
          name: "trialExpiry",
        },
      ],
    },
    {
      description: "Reclaims storage nothing references any more.",
      health: "failing",
      id: "storage-maintenance",
      lastFailedAt: failedRun.startedAt,
      lastRun: failedRun,
      lastSucceededAt: succeededRun.startedAt,
      name: "Storage maintenance",
      schedule: {
        cron: "0 * * * *",
        description: "Every hour, on the hour",
        nextRunAt: "2026-12-04T12:00:00.000Z",
        previousRunAt: "2026-12-04T11:00:00.000Z",
        timezone: "UTC",
      },
      steps: [
        {
          description: "Deletes unreferenced blobs.",
          label: "Blob garbage collection",
          name: "blobGarbageCollection",
        },
        {
          description: "Deletes old job runs.",
          label: "Job run retention",
          name: "jobRunRetention",
        },
      ],
    },
  ],
};

const FAILED_RUN_DETAIL: RootJobRunResponse = {
  ...failedRun,
  output: {
    lines: [
      {
        at: "2026-12-04T11:00:01.250Z",
        level: "error",
        step: "blobGarbageCollection",
        text: "blobGarbageCollection failed: Error: bucket unavailable",
      },
    ],
    omittedLines: 2,
  },
  steps: [
    {
      counts: {},
      durationMs: 2_300,
      error: { message: "bucket unavailable", name: "Error" },
      failedItems: 0,
      label: "Blob garbage collection",
      name: "blobGarbageCollection",
      startedAt: failedRun.startedAt,
      status: "failed",
    },
    {
      counts: { deleted: 4 },
      durationMs: 90,
      error: null,
      failedItems: 0,
      label: "Job run retention",
      name: "jobRunRetention",
      startedAt: "2026-12-04T11:00:02.300Z",
      status: "succeeded",
    },
  ],
};

export const rootJobsHandlers = [
  http.get("http://localhost:3001/root/jobs", () =>
    HttpResponse.json(ROOT_TEST_JOBS),
  ),
  http.get<{ jobId: string }>(
    "http://localhost:3001/root/jobs/:jobId/runs",
    ({ params, request }) => {
      if (!ROOT_TEST_JOBS.jobs.some((job) => job.id === params.jobId)) {
        return HttpResponse.json({ error: "Job not found" }, { status: 404 });
      }
      const status = new URL(request.url).searchParams.get("status");
      const runs =
        params.jobId === "storage-maintenance"
          ? [failedRun, succeededRun].filter(
              (run) => status === null || run.status === status,
            )
          : [];
      return HttpResponse.json({ nextCursor: null, runs });
    },
  ),
  http.get<{ jobId: string; runId: string }>(
    "http://localhost:3001/root/jobs/:jobId/runs/:runId",
    ({ params }) =>
      params.runId === ROOT_TEST_FAILED_RUN_ID
        ? HttpResponse.json(FAILED_RUN_DETAIL)
        : HttpResponse.json({ error: "Job run not found" }, { status: 404 }),
  ),
];
