import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  POST_DEPLOY_EXEMPT_TABLES,
  validatePostMigrationRowCounts,
} from "./softResetChecks";
import type { ResetRun } from "./softResetRuntime";
import { readResetSchema } from "./softResetSchema";
import {
  planTransparencyLog,
  readTransparencyLogPlan,
} from "./softResetTransparencyChecks";

test("exempt post-deploy tables exist in the shipped migration snapshot", () => {
  const root = resolve(import.meta.dir, "../../..");
  const schema = readResetSchema(root);
  for (const table of POST_DEPLOY_EXEMPT_TABLES.keys()) {
    expect(schema.names).toContain(table);
  }
});

test("post-migration row verification allows job_runs and transparency_logs metadata only", () => {
  const names = ["job_runs", "transparency_logs", "users"];
  const counts = (jobRuns: number, logs: number, users: number) => [
    { name: "job_runs", rows: jobRuns },
    { name: "transparency_logs", rows: logs },
    { name: "users", rows: users },
  ];
  expect(validatePostMigrationRowCounts(counts(0, 1, 0), names)).toEqual({
    job_runs: 0,
    transparency_logs: 1,
  });
  expect(validatePostMigrationRowCounts(counts(3, 0, 0), names)).toEqual({
    job_runs: 3,
    transparency_logs: 0,
  });
  expect(
    validatePostMigrationRowCounts([{ name: "users", rows: 0 }], ["users"]),
  ).toEqual({});

  for (const nonEmpty of [counts(0, 1, 1), counts(1, 0, 1), counts(0, 2, 0)]) {
    expect(() => validatePostMigrationRowCounts(nonEmpty, names)).toThrow(
      "Application data is not empty after migration.",
    );
  }
});

test.each([
  ["non-array", { name: "users", rows: 0 }],
  ["non-object entry", [null, { name: "users", rows: 0 }]],
  ["array entry", [[], { name: "users", rows: 0 }]],
  ["missing table", [{ name: "job_runs", rows: 0 }]],
  [
    "duplicate cron table hiding missing application table",
    [
      { name: "job_runs", rows: 0 },
      { name: "job_runs", rows: 1 },
    ],
  ],
  [
    "unexpected table name",
    [
      { name: "job_runs", rows: 0 },
      { name: "other", rows: 0 },
    ],
  ],
  [
    "negative cron row count",
    [
      { name: "job_runs", rows: -1 },
      { name: "users", rows: 0 },
    ],
  ],
  [
    "fractional row count",
    [
      { name: "job_runs", rows: 1.5 },
      { name: "users", rows: 0 },
    ],
  ],
  [
    "string row count",
    [
      { name: "job_runs", rows: "0" },
      { name: "users", rows: 0 },
    ],
  ],
] as const)(
  "post-migration row verification rejects malformed payload (%s)",
  (_label, payload) => {
    expect(() =>
      validatePostMigrationRowCounts(payload, ["job_runs", "users"]),
    ).toThrow("Invalid database verification result.");
  },
);

test("soft-reset keeps a fresh logId, rotates a live one it witnesses itself, and refuses the rest", () => {
  const live = "transparency.example.test/v1/live";
  const configured = { transparencyActiveLogId: live };
  expect(
    planTransparencyLog(
      ["transparency.example.test/v1/old"],
      configured,
      "staging",
    ),
  ).toEqual({ status: "keep" });
  expect(
    planTransparencyLog([live], { ...configured, hasWitnessEnv: true }, "prod"),
  ).toEqual({
    status: "rotate",
    configuredLogId: live,
    existingLogIds: [live],
  });
  expect(() => planTransparencyLog([live], configured, "prod")).toThrow(
    "already exists in the prod database",
  );
  expect(() => planTransparencyLog("not-an-array", configured, "prod")).toThrow(
    "Invalid database verification result.",
  );
});

test("readTransparencyLogPlan skips querying transparency_logs when to_regclass is null", async () => {
  const dir = mkdtempSync(join(tmpdir(), "soft-reset-regclass-"));
  try {
    const queries: string[] = [];
    const run = {
      dir,
      tier: "staging",
      exec: async (args: readonly string[]) => {
        const sql = args.at(-1) ?? "";
        queries.push(sql);
        if (sql.includes("to_regclass('public.transparency_logs')")) {
          return "false";
        }
        throw new Error(`unexpected query when table absent: ${sql}`);
      },
    } as unknown as ResetRun;
    const plan = await readTransparencyLogPlan(
      run,
      {
        postgres_db: "db",
        postgres_host: "host",
        postgres_migration_password: "pw",
        postgres_migration_user: "user",
      },
      {
        account: "account",
        domain: "example.test",
        organization: "organization",
        transparencyActiveLogId: "transparency.example.test/v1/fresh",
      },
    );
    expect(plan).toEqual({ status: "keep" });
    expect(queries).toHaveLength(1);
    expect(
      JSON.parse(
        readFileSync(join(dir, "transparency-logs-before.json"), "utf8"),
      ),
    ).toEqual({
      configuredLogId: "transparency.example.test/v1/fresh",
      existingLogIds: [],
    });
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});
