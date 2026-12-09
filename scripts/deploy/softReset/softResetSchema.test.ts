import { expect, test } from "bun:test";
import { readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { fixture } from "./softReset.testUtils";
import {
  POST_DEPLOY_CRON_TABLES,
  validatePostMigrationRowCounts,
} from "./softResetChecks";
import { readResetSchema } from "./softResetSchema";

test("reset preflight accepts the shipped migration layout", () => {
  const root = resolve(import.meta.dir, "../../..");
  const files = readdirSync(join(root, "packages/api-shared/drizzle"));
  const schema = readResetSchema(root);
  expect(schema.migrations).toHaveLength(
    files.filter((file) => file.endsWith(".sql")).length,
  );
  expect(schema.names).toContain("users");
  for (const table of POST_DEPLOY_CRON_TABLES) {
    expect(schema.names).toContain(table);
  }
});

test("reset preflight rejects SQL outside the migration journal", () => {
  const f = fixture();
  try {
    f.write("packages/api-shared/drizzle/0002_unregistered.sql", "SELECT 1;");
    expect(() => readResetSchema(f.repo)).toThrow(
      "missing from the reset migration journal",
    );
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("reset preflight rejects replacing 0000_greenfield_baseline", () => {
  const f = fixture();
  try {
    f.write("packages/api-shared/drizzle/0000_collapsed.sql", "SELECT 1;");
    rmSync(
      join(f.repo, "packages/api-shared/drizzle/0000_greenfield_baseline.sql"),
    );
    f.write(
      "packages/api-shared/drizzle/meta/_journal.json",
      JSON.stringify({
        entries: [
          { idx: 0, tag: "0000_collapsed", when: 1000 },
          { idx: 1, tag: "0001_rename_users", when: 2000 },
        ],
      }),
    );
    expect(() => readResetSchema(f.repo)).toThrow(
      "Invalid reset migration journal entry at index 0",
    );
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test.each([
  { idx: 0, tag: "0001_rename_users", when: 2000 },
  { idx: 1, tag: "0001_rename_users", when: 1000 },
  { idx: 1, tag: "0001_missing_sql", when: 2000 },
  { idx: 1, tag: 1, when: 2000 },
  { idx: 1, tag: "0001_rename_users", when: 2000.5 },
  { idx: 1, tag: "0000_greenfield_baseline", when: 2000 },
])("rejects an invalid second journal entry %j", (entry) => {
  const f = fixture();
  try {
    f.write(
      "packages/api-shared/drizzle/meta/_journal.json",
      JSON.stringify({
        entries: [
          { idx: 0, tag: "0000_greenfield_baseline", when: 1000 },
          entry,
        ],
      }),
    );
    expect(() => readResetSchema(f.repo)).toThrow(
      "Invalid reset migration journal entry at index 1",
    );
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test.each([
  ["archive", "users"],
  ["public", "invalid-name"],
])("rejects unsupported snapshot table %s.%s", (schema, name) => {
  const f = fixture();
  try {
    f.write(
      "packages/api-shared/drizzle/meta/0001_snapshot.json",
      JSON.stringify({
        tables: {
          [`${schema}.${name}`]: { schema, name },
        },
      }),
    );
    expect(() => readResetSchema(f.repo)).toThrow("Unsupported table");
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test.each([
  [
    "_journal.json",
    { entries: [] },
    "Empty or malformed reset migration journal",
  ],
  [
    "_journal.json",
    { entries: {} },
    "Empty or malformed reset migration journal",
  ],
  ["0001_snapshot.json", { tables: {} }, "No application tables"],
] as const)("rejects %s containing %j", (file, contents, error) => {
  const f = fixture();
  try {
    f.write(
      `packages/api-shared/drizzle/meta/${file}`,
      JSON.stringify(contents),
    );
    expect(() => readResetSchema(f.repo)).toThrow(error);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("post-migration row verification allows job_runs cron ticks only", () => {
  const names = ["job_runs", "users"];
  const empty = validatePostMigrationRowCounts(
    [
      { name: "job_runs", rows: 0 },
      { name: "users", rows: 0 },
    ],
    names,
  );
  expect(empty.get("job_runs")).toBe(0);
  expect(empty.get("users")).toBe(0);

  const afterCron = validatePostMigrationRowCounts(
    [
      { name: "job_runs", rows: 3 },
      { name: "users", rows: 0 },
    ],
    names,
  );
  expect(afterCron.get("job_runs")).toBe(3);

  expect(() =>
    validatePostMigrationRowCounts(
      [
        { name: "job_runs", rows: 0 },
        { name: "users", rows: 1 },
      ],
      names,
    ),
  ).toThrow("Application data is not empty after migration.");

  expect(() =>
    validatePostMigrationRowCounts(
      [
        { name: "job_runs", rows: 1 },
        { name: "users", rows: 1 },
      ],
      names,
    ),
  ).toThrow("Application data is not empty after migration.");
});

test.each([
  ["non-array", { name: "users", rows: 0 }],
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
