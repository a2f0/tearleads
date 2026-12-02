import { expect, test } from "bun:test";
import {
  cpSync,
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

test("audit validates the shipped API, client SQLite, and backup modules without coupling to transient worktree files", () => {
  const f = fixture();
  try {
    for (const rel of [
      "packages/api-shared/drizzle",
      "packages/client-sdk/src/data/sqlite/migrations/localSchemaMigrations.ts",
      "packages/client-sdk/src/data/sqlite/schema",
      "packages/client-sdk/src/data/backup/backupConstants.ts",
      "packages/client-sdk/src/data/backup/backupFileHeader.ts",
      "packages/client-sdk/src/data/backup/backupChunkValidation.ts",
    ]) {
      rmSync(join(f.repo, rel), { recursive: true, force: true });
      cpSync(join(repoRoot, rel), join(f.repo, rel), { recursive: true });
    }
    const hygiene = checkResetHygiene(f.repo);
    expect(hygiene.schema.migrations.length).toBeGreaterThanOrEqual(20);
    expect(hygiene.localSchemaVersion).toBeGreaterThanOrEqual(19);
    expect(hygiene.backupFormatVersion).toBeGreaterThanOrEqual(19);

    const script = join(f.repo, "scripts/deploy/softReset/softReset.ts");
    for (const args of [
      ["--audit"],
      ["staging", "--audit"],
      ["both", "--audit"],
    ]) {
      const result = Bun.spawnSync([process.execPath, script, ...args], {
        cwd: f.repo,
        env: { PATH: "/nonexistent", HOME: f.home },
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
  } finally {
    rmSync(f.root, { recursive: true, force: true });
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
      expect(result.stderr.toString()).toContain("rerun the command");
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

test("hygiene fails closed on missing modules, broken SQLite ledgers, shims, and aliased backup fallbacks", () => {
  const f = fixture();
  try {
    rmSync(
      join(
        f.repo,
        "packages/client-sdk/src/data/sqlite/migrations/localSchemaMigrations.ts",
      ),
    );
    expect(() => checkResetHygiene(f.repo)).toThrow(
      "Missing client SQLite migration registry",
    );

    f.write(
      "packages/client-sdk/src/data/sqlite/migrations/localSchemaMigrations.ts",
      `export const LOCAL_SCHEMA_BASELINE: LocalSchemaStep = { name: "baseline", version: 1 };
export const localSchemaMigrations = [{ name: "step_two", version: 3 }];
export function assertLocalSchemaMigrations() {}`,
    );
    expect(() => checkResetHygiene(f.repo)).toThrow("expected 2");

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

    f.write(
      "packages/client-sdk/src/data/backup/backupConstants.ts",
      "export const BACKUP_FORMAT_VERSION = 19;\n",
    );
    f.write(
      "packages/client-sdk/src/data/backup/backupFileHeader.ts",
      'if (version !== BACKUP_FORMAT_VERSION) { throw new Error("no"); }\n',
    );
    f.write(
      "packages/client-sdk/src/data/backup/backupChunkValidation.ts",
      `if (
  readProperty(
    manifest,
    "version",
  ) !== BACKUP_FORMAT_VERSION
) { throw new Error("no"); }`,
    );
    expect(checkResetHygiene(f.repo).backupFormatVersion).toBe(19);

    f.write(
      "packages/client-sdk/src/data/backup/backupChunkValidation.ts",
      `const v = readProperty(manifest, "version");
if (v < BACKUP_FORMAT_VERSION) { convertLegacy(); }
if (readProperty(manifest, "version") !== BACKUP_FORMAT_VERSION) { throw new Error("no"); }`,
    );
    expect(() => checkResetHygiene(f.repo)).toThrow(
      "strictly refuse obsolete versions",
    );

    rmSync(
      join(f.repo, "packages/client-sdk/src/data/backup/backupConstants.ts"),
    );
    expect(() => checkResetHygiene(f.repo)).toThrow(
      "Missing local backup format modules",
    );
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("missing origin/main or unmerged commit fails credentials and releases lock; merged commit writes summary", () => {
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

    f.write("packages/website/package.json", '{"private":true}\n');
    commitAll(f.repo, f.env, "unmerged-local-commit");

    const refused = f.run();
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr.toString()).toContain("merged into origin/main");
    expect(existsSync(join(f.root, "calls.jsonl"))).toBe(false);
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

test("missing stack directory and edge/website overrides fail closed before cloud calls", () => {
  const missingDir = fixture();
  try {
    rmSync(join(missingDir.repo, "terraform/stacks/prod/edge"), {
      recursive: true,
      force: true,
    });
    const result = missingDir.run();
    expect(result.exitCode).toBe(1);
    expect(existsSync(join(missingDir.root, "calls.jsonl"))).toBe(false);
  } finally {
    rmSync(missingDir.root, { recursive: true, force: true });
  }

  for (const stack of ["edge", "website"] as const) {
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
  }
}, 30_000);
