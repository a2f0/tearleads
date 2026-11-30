import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { fixture } from "./softReset.testUtils";
import { checkResetHygiene, RESET_SCRUB_TARGETS } from "./softResetHygiene";

const repoRoot = resolve(import.meta.dir, "../../..");
const command = join(import.meta.dir, "softReset.ts");

function commitAll(repo: string, env: NodeJS.ProcessEnv, message = "update") {
  for (const args of [
    ["add", "."],
    [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.test",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "core.hooksPath=/dev/null",
      "commit",
      "--quiet",
      "-m",
      message,
    ],
  ]) {
    const result = Bun.spawnSync(["git", ...args], { cwd: repo, env });
    if (result.exitCode) throw new Error(result.stderr.toString());
  }
}

test("audit passes on the live repository without credentials or provider tools", () => {
  const hygiene = checkResetHygiene(repoRoot);
  expect(hygiene.schema.migrations.length).toBeGreaterThan(0);
  expect(hygiene.localSchemaVersion).toBeGreaterThanOrEqual(19);
  expect(hygiene.backupFormatVersion).toBeGreaterThanOrEqual(17);

  for (const args of [
    ["--audit"],
    ["staging", "--audit"],
    ["both", "--audit"],
  ]) {
    const result = Bun.spawnSync([process.execPath, command, ...args], {
      cwd: repoRoot,
      env: { PATH: "/nonexistent", HOME: "/nonexistent" },
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(result.stdout.toString()).toContain("AUDIT");
    expect(result.stdout.toString()).toContain("0000_greenfield_baseline");
    expect(result.stdout.toString()).toContain(
      "OpenAPI flag-day ignores: none",
    );
    for (const target of RESET_SCRUB_TARGETS) {
      expect(result.stdout.toString()).toContain(target);
    }
  }
});

test.each([
  "scripts/checks/openApiCompatibilityErrors.ignore",
  "scripts/checks/openApiCustomCompatibility.ignore",
])(
  "OpenAPI ignore file %s fails credentials and releases lock",
  (ignoreFile) => {
    const f = fixture();
    const lock = join(f.home, ".local/state/tearleads-soft-reset/prod.lock");
    try {
      f.write(ignoreFile, "# temporary flag-day entry\n");
      commitAll(f.repo, f.env, "add-ignore");

      const audit = Bun.spawnSync(
        [
          process.execPath,
          join(f.repo, "scripts/deploy/softReset/softReset.ts"),
          "prod",
          "--audit",
        ],
        { cwd: f.repo, env: f.env },
      );
      expect(audit.exitCode).toBe(1);
      expect(audit.stderr.toString()).toContain(ignoreFile);

      const result = f.run();
      expect(result.exitCode).toBe(1);
      expect(result.stderr.toString()).toContain(ignoreFile);
      expect(existsSync(join(f.root, "calls.jsonl"))).toBe(false);
      expect(existsSync(lock)).toBe(false);
      expect(f.records().record.steps[0]).toMatchObject({
        label: "credentials",
        status: "failed",
      });
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  },
  30_000,
);

test("hygiene rejects broken SQLite ledgers, unledgered shims, and legacy backup fallbacks while tolerating comments and formatting", () => {
  const f = fixture();
  try {
    f.write(
      "packages/client-sdk/src/data/sqlite/migrations/localSchemaMigrations.ts",
      `export const LOCAL_SCHEMA_BASELINE: LocalSchemaStep = { name: "baseline", version: 1 };
export const localSchemaMigrations = [{ name: "step_two", version: 3 }];
export function assertLocalSchemaMigrations() {}`,
    );
    expect(() => checkResetHygiene(f.repo)).toThrow("expected 2");

    // Comments mentioning version: 99 or migrate( must not false-positive.
    f.write(
      "packages/client-sdk/src/data/sqlite/migrations/localSchemaMigrations.ts",
      `export const LOCAL_SCHEMA_BASELINE: LocalSchemaStep = { name: "baseline", version: 1 };
export const localSchemaMigrations = [
  // version: 99 in a comment
  { name: "step_two", version: 2 },
];
export function assertLocalSchemaMigrations() {}`,
    );
    f.write(
      "packages/client-sdk/src/data/sqlite/schema/goodTable.ts",
      "// migrate(execSql) in comment is ignored\nexport const table = {};",
    );
    expect(checkResetHygiene(f.repo).localSchemaVersion).toBe(2);

    f.write(
      "packages/client-sdk/src/data/sqlite/schema/badTable.ts",
      "export const table = { migrate(execSql: unknown) { return execSql; } };",
    );
    expect(() => checkResetHygiene(f.repo)).toThrow(
      "Unledgered SQLite table migrate shim",
    );
    rmSync(
      join(f.repo, "packages/client-sdk/src/data/sqlite/schema/badTable.ts"),
    );

    // Multi-line wrapped !== guards pass when no legacy < comparison exists.
    f.write(
      "packages/app/src/providers/db/localBackupPayload.ts",
      `export const BACKUP_FORMAT_VERSION = 17;
if (
  readProperty(
    payload,
    "version",
  ) !== BACKUP_FORMAT_VERSION
) { throw new Error("no"); }`,
    );
    f.write(
      "packages/app/src/providers/db/localBackupFormat.ts",
      `if (
  readProperty(
    envelope,
    "version",
  ) !== BACKUP_FORMAT_VERSION
) { throw new Error("no"); }`,
    );
    expect(checkResetHygiene(f.repo).backupFormatVersion).toBe(17);

    // Keeping the !== guard intact while adding a `< BACKUP_FORMAT_VERSION`
    // legacy converter branch must still fail on the legacy comparison detector.
    f.write(
      "packages/app/src/providers/db/localBackupPayload.ts",
      `export const BACKUP_FORMAT_VERSION = 17;
if (readProperty(payload, "version") < BACKUP_FORMAT_VERSION) { convertLegacy(); }
if (readProperty(payload, "version") !== BACKUP_FORMAT_VERSION) { throw new Error("no"); }`,
    );
    expect(() => checkResetHygiene(f.repo)).toThrow(
      "strictly refuse obsolete versions",
    );
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("missing origin/main or unmerged commit fails credentials and releases lock; merged commit writes summary only after success", () => {
  const f = fixture();
  const origin = join(f.root, "origin.git");
  const lock = join(f.home, ".local/state/tearleads-soft-reset/prod.lock");
  const stateDir = join(f.home, ".local/state/tearleads-soft-reset");
  const clearRuns = () => {
    for (const entry of readdirSync(stateDir)) {
      rmSync(join(stateDir, entry), { recursive: true, force: true });
    }
  };
  try {
    expect(
      Bun.spawnSync(["git", "init", "--bare", "--quiet", origin], {
        env: f.env,
      }).exitCode,
    ).toBe(0);
    expect(
      Bun.spawnSync(["git", "remote", "add", "origin", origin], {
        cwd: f.repo,
        env: f.env,
      }).exitCode,
    ).toBe(0);

    // Remote configured without fetched origin/main fails cleanly in credentials.
    const missingRef = f.run();
    expect(missingRef.exitCode).toBe(1);
    expect(missingRef.stderr.toString()).toContain("Missing origin/main ref");
    expect(existsSync(lock)).toBe(false);
    clearRuns();

    expect(
      Bun.spawnSync(
        [
          "git",
          "-c",
          "core.hooksPath=/dev/null",
          "push",
          "--quiet",
          "origin",
          "HEAD:refs/heads/main",
        ],
        { cwd: f.repo, env: f.env },
      ).exitCode,
    ).toBe(0);
    expect(
      Bun.spawnSync(["git", "fetch", "--quiet", "origin", "main"], {
        cwd: f.repo,
        env: f.env,
      }).exitCode,
    ).toBe(0);

    // Local unmerged commit ahead of origin/main fails in credentials.
    f.write("packages/website/package.json", '{"private":true}\n');
    commitAll(f.repo, f.env, "unmerged-local-commit");

    const refused = f.run();
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr.toString()).toContain("merged into origin/main");
    expect(existsSync(join(f.root, "calls.jsonl"))).toBe(false);
    expect(existsSync(lock)).toBe(false);
    clearRuns();

    // Push/fetch so HEAD is merged into origin/main.
    expect(
      Bun.spawnSync(
        [
          "git",
          "-c",
          "core.hooksPath=/dev/null",
          "push",
          "--quiet",
          "origin",
          "HEAD:refs/heads/main",
        ],
        { cwd: f.repo, env: f.env },
      ).exitCode,
    ).toBe(0);
    expect(
      Bun.spawnSync(["git", "fetch", "--quiet", "origin", "main"], {
        cwd: f.repo,
        env: f.env,
      }).exitCode,
    ).toBe(0);

    const succeeded = f.run();
    expect(succeeded.exitCode, succeeded.stderr.toString()).toBe(0);
    const { dir } = f.records();
    expect(statSync(join(dir, "plan-summary.json")).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, "summary.json")).mode & 0o777).toBe(0o600);
    const summary = JSON.parse(readFileSync(join(dir, "summary.json"), "utf8"));
    expect(summary).toMatchObject({
      tier: "prod",
      databaseBranchBefore: "old-branch",
      databaseBranchAfter: "new-branch",
      bucket: "tearleads-blobs-prod",
      apiMigrations: 2,
      publicTables: 5,
    });
    expect(JSON.stringify(summary)).not.toContain("SECRET_CANARY");
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
}, 35_000);

test.each([
  ["maintenance-not-serving", "API maintenance response is not active"],
  ["maintenance-missing-header", "API maintenance response is not active"],
  ["maintenance-nxdomain", "curl failed;"],
  ["maintenance-app-down", "Public health check did not return HTTP 200"],
])(
  "post-drain %s aborts at recheck-identities before dropping database objects",
  (fault, message) => {
    const f = fixture();
    try {
      writeFileSync(join(f.root, fault), "");
      const result = f.run();
      expect(result.exitCode).toBe(1);
      expect(result.stderr.toString()).toContain(message);
      expect(f.records().record.steps.at(-1)).toMatchObject({
        label: "recheck-identities",
        status: "failed",
      });
      expect(
        f.calls().some((call) => call[0] === "drop-postgres-owned.sh"),
      ).toBe(false);
      expect(
        existsSync(join(f.home, ".local/state/tearleads-soft-reset/prod.lock")),
      ).toBe(true);
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  },
  30_000,
);

test("both mode pre-checks prod lock before staging, completes staging before prod, and stops before prod when staging fails", () => {
  const locked = fixture();
  try {
    mkdirSync(
      join(locked.home, ".local/state/tearleads-soft-reset/prod.lock"),
      { recursive: true, mode: 0o700 },
    );
    const auditBlocked = Bun.spawnSync(
      [
        process.execPath,
        join(locked.repo, "scripts/deploy/softReset/softReset.ts"),
        "--audit",
      ],
      { cwd: locked.repo, env: locked.env },
    );
    expect(auditBlocked.exitCode).toBe(1);
    expect(auditBlocked.stderr.toString()).toContain("Reset lock exists");

    const applyBlocked = Bun.spawnSync(
      [
        process.execPath,
        join(locked.repo, "scripts/deploy/softReset/softReset.ts"),
        "both",
        "--apply",
        "--confirm",
        "RESET staging AND prod APPLICATION DATA",
      ],
      { cwd: locked.repo, env: locked.env },
    );
    expect(applyBlocked.exitCode).toBe(1);
    expect(applyBlocked.stderr.toString()).toContain("prod.lock");
    expect(existsSync(join(locked.root, "calls.jsonl"))).toBe(false);
  } finally {
    rmSync(locked.root, { recursive: true, force: true });
  }

  const ok = fixture();
  try {
    writeFileSync(join(ok.root, "multi-tier"), "");
    const result = Bun.spawnSync(
      [
        process.execPath,
        join(ok.repo, "scripts/deploy/softReset/softReset.ts"),
        "both",
        "--apply",
        "--confirm",
        "RESET staging AND prod APPLICATION DATA",
      ],
      { cwd: ok.repo, env: ok.env },
    );
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    const deploys = ok
      .calls()
      .filter(
        (call) =>
          call[0] === "deployApiMaintenance.sh" ||
          call[0] === "deployWebsite.sh",
      );
    expect(deploys).toEqual([
      ["deployApiMaintenance.sh", "staging"],
      ["deployWebsite.sh", "staging", "--skip-terraform"],
      ["deployApiMaintenance.sh", "prod"],
      ["deployWebsite.sh", "prod", "--skip-terraform"],
    ]);
  } finally {
    rmSync(ok.root, { recursive: true, force: true });
  }

  const failed = fixture();
  try {
    writeFileSync(join(failed.root, "multi-tier"), "");
    writeFileSync(join(failed.root, "fail-staging-deploy-api"), "");
    const result = Bun.spawnSync(
      [
        process.execPath,
        join(failed.repo, "scripts/deploy/softReset/softReset.ts"),
        "both",
        "--apply",
        "--confirm",
        "RESET staging AND prod APPLICATION DATA",
      ],
      { cwd: failed.repo, env: failed.env },
    );
    expect(result.exitCode).toBe(1);
    expect(
      failed
        .calls()
        .some(
          (call) => call[0] === "deployApiMaintenance.sh" && call[1] === "prod",
        ),
    ).toBe(false);
    expect(
      existsSync(
        join(failed.home, ".local/state/tearleads-soft-reset/staging.lock"),
      ),
    ).toBe(true);
    expect(
      existsSync(
        join(failed.home, ".local/state/tearleads-soft-reset/prod.lock"),
      ),
    ).toBe(false);
  } finally {
    rmSync(failed.root, { recursive: true, force: true });
  }
}, 45_000);

test.each(["edge", "website"] as const)(
  "%s override is refused by both --audit and --apply before cloud calls",
  (stack) => {
    const f = fixture();
    try {
      const override = join(
        f.repo,
        `terraform/stacks/prod/${stack}/foreign_override.tf`,
      );
      mkdirSync(join(override, ".."), { recursive: true, mode: 0o700 });
      writeFileSync(override, `foreign ${stack} override`);

      const audit = Bun.spawnSync(
        [
          process.execPath,
          join(f.repo, "scripts/deploy/softReset/softReset.ts"),
          "prod",
          "--audit",
        ],
        { cwd: f.repo, env: f.env },
      );
      expect(audit.exitCode).toBe(1);
      expect(audit.stderr.toString()).toContain(
        `Foreign ${stack} override exists`,
      );

      const result = f.run();
      expect(result.exitCode).toBe(1);
      expect(result.stderr.toString()).toContain(
        `Foreign ${stack} override exists`,
      );
      expect(existsSync(join(f.root, "calls.jsonl"))).toBe(false);
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  },
  30_000,
);
