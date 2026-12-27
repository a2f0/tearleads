import { expect, test } from "bun:test";
import { mkdir, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import {
  copyRepoFiles,
  createRealTempDir,
  readCallLog,
  removeDir,
  runCapturedProcess,
  writeExecutables,
} from "./support/shellScriptTestKit";

// scripts/admin/designateOperatorOrg.sh designates the operator organization,
// whose administrators hold root, through the API CLI. Against a deployed tier it
// must reach that tier's database with the migration login over verified TLS,
// whatever connection the operator's shell inherited.

const pathKey = "PATH";
const ORGANIZATION_ID = "0b3c5d7e-1f2a-4b3c-8d4e-5f6a7b8c9d0e";
const SCRIPT = "scripts/admin/designateOperatorOrg.sh";
// The fake CLI logs one field per connection input, "unset" when absent.
const LOGGED_ENV = [
  "NODE_ENV",
  "API_DATABASE",
  "POSTGRES_HOST",
  "POSTGRES_PORT",
  "POSTGRES_USER",
  "POSTGRES_PASSWORD",
  "POSTGRES_DATABASE",
  "POSTGRES_SSL",
  "POSTGRES_SSL_REJECT_UNAUTHORIZED",
  "DATABASE_URL",
  "POSTGRES_URL",
  "PGHOST",
] as const;

async function runDesignation(
  args: readonly string[],
  env: Record<string, string> = {},
) {
  const root = await createRealTempDir("tearleads-designate-operator-");
  const log = resolve(root, "calls.log");
  const scratch = resolve(root, "tmp");
  try {
    await copyRepoFiles(root, [SCRIPT]);
    await mkdir(resolve(root, "packages/api-cli"), { recursive: true });
    await mkdir(scratch);
    await writeExecutables(root, {
      "bin/bun": [
        "#!/bin/sh",
        `printf '%s\\n' "bun|$(pwd -P)|$*${LOGGED_ENV.map((name) => `|\${${name}:-unset}`).join("")}" >> "$DESIGNATE_TEST_LOG"`,
        `exit "\${DESIGNATE_TEST_BUN_EXIT:-0}"`,
      ],
      "terraform/scripts/run-postgres-stack.sh": [
        "#!/bin/sh",
        'printf \'terraform|%s\\n\' "$*" >> "$DESIGNATE_TEST_LOG"',
        'printf \'{"postgres_host":"fixture.pg.psdb.cloud","postgres_migration_port":"5432","postgres_db":"fixture-db","postgres_migration_user":"migration.user","postgres_migration_password":"migration-password"}\\n\'',
      ],
    });
    const { exitCode, stdout, stderr } = await runCapturedProcess(
      ["bash", resolve(root, SCRIPT), ...args],
      {
        cwd: root,
        env: {
          PATH: `${resolve(root, "bin")}:${process.env[pathKey] ?? ""}`,
          TMPDIR: scratch,
          DESIGNATE_TEST_LOG: log,
          ...env,
        },
      },
    );
    const calls = await readCallLog(log);
    return {
      apiCliDir: resolve(root, "packages/api-cli"),
      calls,
      exitCode,
      leftovers: await readdir(scratch),
      stderr,
      stdout,
    };
  } finally {
    await removeDir(root);
  }
}

const inheritedConnection = {
  DATABASE_URL: "postgres://inherited/db",
  POSTGRES_URL: "postgres://inherited/db",
  PGHOST: "inherited-host",
  POSTGRES_PASSWORD: "inherited-password",
};

test.each(["staging", "prod"])(
  "%s designates with the migration login over verified TLS, ignoring inherited connections",
  async (tier) => {
    const run = await runDesignation(
      [tier, ORGANIZATION_ID],
      inheritedConnection,
    );
    expect(run.exitCode, run.stderr).toBe(0);
    expect(run.calls).toEqual([
      `terraform|${tier} output -json api_connection`,
      [
        "bun",
        run.apiCliDir,
        `src/index.ts designate-operator-org ${ORGANIZATION_ID}`,
        "production",
        "postgres",
        "fixture.pg.psdb.cloud",
        "5432",
        "migration.user",
        "migration-password",
        "fixture-db",
        "true",
        "true",
        "unset",
        "unset",
        "unset",
      ].join("|"),
    ]);
    expect(run.leftovers).toEqual([]);
  },
);

test("a failed designation exits non-zero and still removes the connection file", async () => {
  const run = await runDesignation(["prod", ORGANIZATION_ID], {
    DESIGNATE_TEST_BUN_EXIT: "1",
  });
  expect(run.exitCode).toBe(1);
  expect(run.calls).toHaveLength(2);
  expect(run.leftovers).toEqual([]);
});

test("dev designates with the inherited connection and never reads Terraform", async () => {
  const run = await runDesignation(["dev", ORGANIZATION_ID, "--replace"], {
    DATABASE_URL: "postgres://local/db",
  });
  expect(run.exitCode, run.stderr).toBe(0);
  expect(run.calls).toEqual([
    [
      "bun",
      run.apiCliDir,
      `src/index.ts designate-operator-org ${ORGANIZATION_ID} --replace`,
      ...Array<string>(9).fill("unset"),
      "postgres://local/db",
      "unset",
      "unset",
    ].join("|"),
  ]);
});

test.each([
  ["no arguments", []],
  ["a missing organization ID", ["prod"]],
  ["an unknown tier", ["local", ORGANIZATION_ID]],
  ["an unknown flag", ["prod", ORGANIZATION_ID, "--force"]],
  ["an extra argument", ["prod", ORGANIZATION_ID, "--replace", "extra"]],
  ["a malformed organization ID", ["prod", ORGANIZATION_ID.toUpperCase()]],
])("%s fails before reading any connection", async (_name, args) => {
  const run = await runDesignation(args);
  expect(run.exitCode).toBe(1);
  expect(run.calls).toEqual([]);
  expect(run.stderr.length).toBeGreaterThan(0);
});

test("--help prints usage and succeeds", async () => {
  const run = await runDesignation(["--help"]);
  expect(run.exitCode).toBe(0);
  expect(run.stdout).toContain("Usage: scripts/admin/designateOperatorOrg.sh");
  expect(run.calls).toEqual([]);
});
