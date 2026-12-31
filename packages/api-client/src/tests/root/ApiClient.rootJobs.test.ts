import { expect } from "bun:test";
import { HttpResponse, http } from "msw";
import {
  apiBaseUrl,
  server,
  testApiClient,
} from "../../../test/helpers/apiClientTestHarness";
import { ApiClient } from "../../ApiClient";

const RUN_ID = "11111111-1111-4111-8111-111111111111";
const runStart = "2026-12-04T12:00:00.000Z";

function createJobRunSummary<S extends string = "failed">(
  status = "failed" as S,
) {
  return {
    durationMs: 1200,
    error: "Steps failed: trialExpiry",
    failedSteps: ["trialExpiry"],
    finishedAt: "2026-12-04T12:00:01.200Z",
    id: RUN_ID,
    jobId: "billing-maintenance",
    scheduledAt: runStart,
    startedAt: runStart,
    status,
  };
}

const summary = createJobRunSummary();

testApiClient("root job transports decode jobs, pages, and runs", async () => {
  const seen: string[] = [];
  const jobs = {
    generatedAt: "2026-12-04T12:00:30.000Z",
    jobs: [
      {
        description: "Billing.",
        health: "failing" as const,
        id: "billing-maintenance",
        lastFailedAt: summary.startedAt,
        lastRun: summary,
        lastSucceededAt: null,
        name: "Billing maintenance",
        schedule: {
          cron: "* * * * *",
          description: "Every minute",
          nextRunAt: "2026-12-04T12:01:00.000Z",
          previousRunAt: "2026-12-04T12:00:00.000Z",
          timezone: "UTC" as const,
        },
        steps: [
          {
            description: "Ends trials.",
            label: "Trial expiry",
            name: "trialExpiry",
          },
        ],
      },
    ],
  };
  const run = {
    ...summary,
    output: {
      lines: [
        {
          at: "2026-12-04T12:00:00.500Z",
          level: "error" as const,
          step: "trialExpiry",
          text: "trialExpiry failed: Error: boom",
        },
      ],
      omittedLines: 0,
    },
    steps: [
      {
        counts: { examined: 1 },
        durationMs: 1100,
        error: { message: "boom", name: "Error" },
        failedItems: 0,
        label: "Trial expiry",
        name: "trialExpiry",
        startedAt: summary.startedAt,
        status: "failed" as const,
      },
    ],
  };
  server.use(
    http.get(`${apiBaseUrl}/root/jobs`, () => HttpResponse.json(jobs)),
    http.get(`${apiBaseUrl}/root/jobs/:jobId/runs`, ({ request }) => {
      seen.push(new URL(request.url).search);
      return HttpResponse.json({ nextCursor: "next", runs: [summary] });
    }),
    http.get(`${apiBaseUrl}/root/jobs/:jobId/runs/:runId`, () =>
      HttpResponse.json(run),
    ),
  );
  const client = new ApiClient(apiBaseUrl);
  expect(await client.listRootJobsResult()).toEqual({ ok: true, data: jobs });
  expect(
    await client.listRootJobRunsResult("billing-maintenance", {
      cursor: "abc",
      status: "failed",
    }),
  ).toEqual({ ok: true, data: { nextCursor: "next", runs: [summary] } });
  expect(seen).toEqual(["?cursor=abc&status=failed"]);
  expect(
    await client.getRootJobRunResult("billing-maintenance", RUN_ID),
  ).toEqual({ ok: true, data: run });
});

testApiClient("a run with an unknown status is refused", async () => {
  server.use(
    http.get(`${apiBaseUrl}/root/jobs/:jobId/runs`, () =>
      HttpResponse.json({
        nextCursor: null,
        runs: [{ ...summary, status: "queued" }],
      }),
    ),
  );
  const client = new ApiClient(apiBaseUrl);
  expect((await client.listRootJobRunsResult("billing-maintenance")).ok).toBe(
    false,
  );
});
