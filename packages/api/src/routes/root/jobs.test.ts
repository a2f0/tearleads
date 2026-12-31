import { beforeAll, expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  type JobRunStepRecord,
  jobRuns,
  type RootAuditAction,
  rootAuditEvents,
} from "@tearleads/api-shared/schema";
import { createTestUser } from "@tearleads/test-utils";
import {
  RootJobRunResponseSchema,
  RootJobRunsResponseSchema,
  RootJobsResponseSchema,
} from "@tearleads/validators/response";
import { and, eq } from "drizzle-orm";
import { grantTestRootAccess } from "../../../test/helpers/auth/rootOperator";
import { authenticate } from "../../../test/helpers/authenticate";
import { registerUser } from "../../../test/helpers/registerUser";
import { routeApp } from "../../routeApp";

const root = createTestUser();
const member = createTestUser();
const MINUTE_MS = 60_000;

function request(path: string, token: string | null = root.token) {
  return Promise.resolve(
    routeApp.request(path, {
      headers: token === null ? {} : { Authorization: `Bearer ${token}` },
    }),
  );
}

async function auditCount(actorUserId: string, action: RootAuditAction) {
  const rows = await db
    .select({ id: rootAuditEvents.id })
    .from(rootAuditEvents)
    .where(
      and(
        eq(rootAuditEvents.actorUserId, actorUserId),
        eq(rootAuditEvents.action, action),
      ),
    );
  return rows.length;
}

const minutesAgo = (minutes: number) =>
  new Date(Date.now() - minutes * MINUTE_MS);

const failedStep: JobRunStepRecord = {
  counts: { "dereferencedBlobs.deleted": 0 },
  durationMs: 12,
  error: { message: "bucket unavailable", name: "Error" },
  failedItems: 0,
  name: "blobGarbageCollection",
  startedAt: minutesAgo(90).toISOString(),
  status: "failed",
};

const failedStartedAt = minutesAgo(90);
let failedRunId = "";
let abandonedRunId = "";
let latestRunId = "";

beforeAll(async () => {
  await registerUser(root);
  await registerUser(member);
  await authenticate(root);
  await authenticate(member);
  await grantTestRootAccess(root);

  const [abandoned] = await db
    .insert(jobRuns)
    .values({
      jobId: "storage-maintenance",
      scheduledAt: minutesAgo(180),
      startedAt: minutesAgo(180),
      status: "running",
    })
    .returning({ id: jobRuns.id });
  const [failed] = await db
    .insert(jobRuns)
    .values({
      error: "Steps failed: blobGarbageCollection",
      finishedAt: new Date(failedStartedAt.getTime() + MINUTE_MS),
      jobId: "storage-maintenance",
      output: {
        lines: [
          {
            at: minutesAgo(90).toISOString(),
            level: "error",
            step: "blobGarbageCollection",
            text: "blobGarbageCollection failed: Error: bucket unavailable",
          },
        ],
        omittedLines: 3,
      },
      scheduledAt: failedStartedAt,
      startedAt: failedStartedAt,
      status: "failed",
      steps: [
        failedStep,
        { ...failedStep, error: null, name: "retired", status: "succeeded" },
      ],
    })
    .returning({ id: jobRuns.id });
  // The latest run started just now, so the job is not late, only running.
  const [latest] = await db
    .insert(jobRuns)
    .values({
      jobId: "storage-maintenance",
      scheduledAt: minutesAgo(0),
      startedAt: new Date(),
      status: "running",
    })
    .returning({ id: jobRuns.id });
  await db.insert(jobRuns).values({
    finishedAt: new Date(),
    jobId: "billing-maintenance",
    scheduledAt: minutesAgo(0),
    startedAt: new Date(),
    status: "succeeded",
  });
  abandonedRunId = abandoned?.id ?? "";
  failedRunId = failed?.id ?? "";
  latestRunId = latest?.id ?? "";
});

test("job routes need a root session, and a refused request records nothing", async () => {
  expect((await request("/root/jobs", null)).status).toBe(401);
  for (const path of [
    "/root/jobs",
    "/root/jobs/storage-maintenance/runs",
    `/root/jobs/storage-maintenance/runs/${failedRunId}`,
  ]) {
    expect((await request(path, member.token)).status).toBe(403);
  }
  expect(await auditCount(member.userId, "root.jobs.list")).toBe(0);
});

test("the job list shows each schedule, latest run, and health, and is audited", async () => {
  const before = await auditCount(root.userId, "root.jobs.list");
  const response = await request("/root/jobs");
  expect(response.status).toBe(200);
  const body = RootJobsResponseSchema.parse(await response.json());
  expect(body.jobs.map((job) => job.id)).toEqual([
    "billing-maintenance",
    "storage-maintenance",
    "transparency-witnessing",
  ]);
  const [billing, storage, transparency] = body.jobs;
  expect(transparency?.schedule).toMatchObject({
    cron: "*/2 * * * *",
    description: "Every 2 minutes",
    timezone: "UTC",
  });
  expect(transparency?.steps.map((step) => step.name)).toEqual([
    "sequenceAndSign",
    "witnessCheckpoints",
  ]);
  expect(billing?.schedule).toMatchObject({
    cron: "* * * * *",
    description: "Every minute",
    timezone: "UTC",
  });
  // Other files record billing runs in this database too.
  expect(billing?.lastRun).not.toBeNull();
  expect(storage?.schedule.description).toBe("Every hour, on the hour");
  const nextRun = new Date(storage?.schedule.nextRunAt ?? 0);
  expect(nextRun.getUTCMinutes()).toBe(0);
  expect(nextRun.getTime()).toBeGreaterThan(Date.parse(body.generatedAt));
  expect(storage?.steps.map((step) => step.name)).toEqual([
    "blobGarbageCollection",
    "expiredCarriedRekeyStages",
    "jobRunRetention",
  ]);
  expect(storage?.health).toBe("running");
  expect(storage?.lastRun).toMatchObject({
    finishedAt: null,
    id: latestRunId,
    status: "running",
  });
  expect(storage?.lastSucceededAt).toBeNull();
  // The abandoned run is older than the failed one.
  expect(storage?.lastFailedAt).toBe(failedStartedAt.toISOString());
  expect(await auditCount(root.userId, "root.jobs.list")).toBe(before + 1);
});

test("a job's runs page newest first, and the failed filter includes abandoned runs", async () => {
  const all = RootJobRunsResponseSchema.parse(
    await (await request("/root/jobs/storage-maintenance/runs")).json(),
  );
  expect(all.runs.map((run) => [run.id, run.status])).toEqual([
    [latestRunId, "running"],
    [failedRunId, "failed"],
    [abandonedRunId, "abandoned"],
  ]);
  expect(all.runs[1]).toMatchObject({
    durationMs: MINUTE_MS,
    error: "Steps failed: blobGarbageCollection",
    failedSteps: ["blobGarbageCollection"],
  });
  expect(all.runs[2]?.error).toContain("never finished");

  const first = RootJobRunsResponseSchema.parse(
    await (
      await request("/root/jobs/storage-maintenance/runs?status=failed&limit=1")
    ).json(),
  );
  expect(first.runs.map((run) => run.id)).toEqual([failedRunId]);
  expect(first.nextCursor).not.toBeNull();
  const second = RootJobRunsResponseSchema.parse(
    await (
      await request(
        `/root/jobs/storage-maintenance/runs?status=failed&limit=1&cursor=${encodeURIComponent(first.nextCursor ?? "")}`,
      )
    ).json(),
  );
  expect(second.runs.map((run) => run.id)).toEqual([abandonedRunId]);
  expect(second.nextCursor).toBeNull();

  const running = RootJobRunsResponseSchema.parse(
    await (
      await request("/root/jobs/storage-maintenance/runs?status=running")
    ).json(),
  );
  expect(running.runs.map((run) => run.id)).toEqual([latestRunId]);

  // A cursor is bound to its listing.
  const misplaced = await request(
    `/root/jobs/storage-maintenance/runs?cursor=${encodeURIComponent(first.nextCursor ?? "")}`,
  );
  expect(misplaced.status).toBe(400);
});

test("a run's detail carries its steps, labels, and captured output", async () => {
  const before = await auditCount(root.userId, "root.jobs.runs.get");
  const response = await request(
    `/root/jobs/storage-maintenance/runs/${failedRunId}`,
  );
  expect(response.status).toBe(200);
  const run = RootJobRunResponseSchema.parse(await response.json());
  expect(run.steps.map((step) => [step.name, step.label, step.status])).toEqual(
    [
      ["blobGarbageCollection", "Blob garbage collection", "failed"],
      ["retired", "retired", "succeeded"],
    ],
  );
  expect(run.steps[0]?.counts).toEqual({ "dereferencedBlobs.deleted": 0 });
  expect(run.output.omittedLines).toBe(3);
  expect(run.output.lines[0]?.text).toContain("bucket unavailable");
  expect(await auditCount(root.userId, "root.jobs.runs.get")).toBe(before + 1);

  const empty = RootJobRunResponseSchema.parse(
    await (
      await request(`/root/jobs/storage-maintenance/runs/${latestRunId}`)
    ).json(),
  );
  expect(empty.output).toEqual({ lines: [], omittedLines: 0 });
});

test("unknown jobs and runs, and malformed ids, are refused", async () => {
  expect((await request("/root/jobs/no-such-job/runs")).status).toBe(404);
  expect(
    (await request(`/root/jobs/no-such-job/runs/${failedRunId}`)).status,
  ).toBe(404);
  // A run is read only under its own job.
  expect(
    (await request(`/root/jobs/billing-maintenance/runs/${failedRunId}`))
      .status,
  ).toBe(404);
  expect((await request("/root/jobs/Bad_Job/runs")).status).toBe(400);
  expect(
    (await request("/root/jobs/storage-maintenance/runs/not-a-uuid")).status,
  ).toBe(400);
  expect(
    (await request("/root/jobs/storage-maintenance/runs?status=abandoned"))
      .status,
  ).toBe(400);
});

// Last in the file: it deletes a run the earlier tests read.
test("a page whose anchor run was deleted by retention is refused, not empty", async () => {
  const first = RootJobRunsResponseSchema.parse(
    await (
      await request("/root/jobs/storage-maintenance/runs?status=failed&limit=1")
    ).json(),
  );
  expect(first.runs.map((run) => run.id)).toEqual([failedRunId]);
  await db.delete(jobRuns).where(eq(jobRuns.id, failedRunId));
  const next = await request(
    `/root/jobs/storage-maintenance/runs?status=failed&limit=1&cursor=${encodeURIComponent(first.nextCursor ?? "")}`,
  );
  expect(next.status).toBe(400);
  expect(await next.json()).toMatchObject({
    error: expect.stringContaining("has since been deleted"),
  });
});
