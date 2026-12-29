import { expect, test } from "bun:test";
import { resolve } from "node:path";
import {
  POST_DEPLOY_EXEMPT_TABLES,
  validatePostMigrationRowCounts,
  validateSoftResetTransparencyLogIds,
} from "./softResetChecks";
import { readResetSchema } from "./softResetSchema";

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

test("soft-reset transparency log reuse guard refuses reusing an existing logId and rejects malformed results", () => {
  expect(
    validateSoftResetTransparencyLogIds(
      ["transparency.example.test/v1/old"],
      "transparency.example.test/v1/new",
      "staging",
    ),
  ).toEqual(["transparency.example.test/v1/old"]);

  expect(() =>
    validateSoftResetTransparencyLogIds(
      ["transparency.example.test/v1/live"],
      "transparency.example.test/v1/live",
      "prod",
    ),
  ).toThrow("already exists in the prod database");

  expect(() =>
    validateSoftResetTransparencyLogIds(
      "not-an-array",
      "transparency.example.test/v1/live",
      "prod",
    ),
  ).toThrow("Invalid database verification result.");
});
