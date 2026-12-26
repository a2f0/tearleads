import { expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import {
  copyRepoFiles,
  createRealTempDir,
  REPO_ROOT,
  readCallLog,
  removeDir,
  runCapturedProcess,
  writeExecutables,
} from "./support/shellScriptTestKit";

// Operators debug deployment scripts with `bash -x`. Every script that moves a
// credential through a shell variable suspends tracing around it, so a traced
// run can be pasted into an issue without leaking the tier's secrets.

const pathKey = "PATH";
const S3_SECRET = "s3-secret-sentinel";
const MIGRATION_PASSWORD = "migration-password-sentinel";

async function tracedRun(scriptPath: string, args: readonly string[]) {
  const root = await createRealTempDir("tearleads-traced-");
  const log = resolve(root, "calls.log");
  const bin = resolve(root, "bin");
  try {
    await copyRepoFiles(root, [
      scriptPath,
      "terraform/scripts/teardownGuard.sh",
    ]);
    await mkdir(resolve(root, "packages/api-cli"), { recursive: true });
    await mkdir(resolve(root, "packages/api-shared"), { recursive: true });
    await writeExecutables(root, {
      "bin/git": '#!/bin/sh\nprintf "%s\\n" "$TRACED_TEST_ROOT"',
      "bin/bun": '#!/bin/sh\nprintf "bun %s\\n" "$*" >> "$TRACED_TEST_LOG"',
      "terraform/scripts/common.sh":
        "load_secrets_env() { :; }\nvalidate_tf_state_env() { :; }",
      "terraform/scripts/run-storage-stack.sh": `#!/bin/sh\nprintf '{"blob_s3_bucket":"fixture","blob_s3_region":"us-east-1","blob_s3_force_path_style":"false","blob_s3_access_key_id":"fixture-key","blob_s3_secret_access_key":"${S3_SECRET}","blob_s3_key_prefix":""}\\n'`,
      "terraform/scripts/run-postgres-stack.sh": `#!/bin/sh\nprintf '{"postgres_host":"fixture.pg.psdb.cloud","postgres_migration_port":"5432","postgres_db":"fixture-db","postgres_migration_user":"migration.user","postgres_migration_password":"${MIGRATION_PASSWORD}"}\\n'`,
    });
    const { exitCode, stdout, stderr } = await runCapturedProcess(
      ["bash", "-x", resolve(root, scriptPath), ...args],
      {
        cwd: root,
        env: {
          PATH: `${bin}:${process.env[pathKey] ?? ""}`,
          TRACED_TEST_ROOT: root,
          TRACED_TEST_LOG: log,
        },
      },
    );
    const calls = await readCallLog(log);
    return { exitCode, stdout, stderr, calls };
  } finally {
    await removeDir(root);
  }
}

async function expectSecretHiddenInTrace(
  scriptPath: string,
  args: readonly string[],
  expectedCall: string,
  secret: string,
) {
  const run = await tracedRun(scriptPath, args);
  expect(run.exitCode, run.stderr).toBe(0);
  expect(run.calls).toEqual([expectedCall]);
  expect(run.stderr).toContain("+ ");
  expect(run.stderr).not.toContain(secret);
  expect(run.stdout).not.toContain(secret);
}

test("a traced bucket listing never prints the storage secret", async () => {
  await expectSecretHiddenInTrace(
    "scripts/admin/listBlobBucketKeys.sh",
    ["staging"],
    "bun src/index.ts blob-store:list-keys",
    S3_SECRET,
  );
});

test("a traced operator designation never prints the migration password", async () => {
  const organizationId = "0b3c5d7e-1f2a-4b3c-8d4e-5f6a7b8c9d0e";
  await expectSecretHiddenInTrace(
    "scripts/admin/designateOperatorOrg.sh",
    ["prod", organizationId],
    `bun src/index.ts designate-operator-org ${organizationId}`,
    MIGRATION_PASSWORD,
  );
});

test("a traced staging drop never prints the migration password", async () => {
  await expectSecretHiddenInTrace(
    "terraform/scripts/drop-postgres-owned.sh",
    ["staging"],
    "bun scripts/dropOwnedObjects.ts",
    MIGRATION_PASSWORD,
  );
});

test("the real credential validators never print a secret under tracing", async () => {
  const script = resolve(REPO_ROOT, "terraform/scripts/common.sh");
  const { exitCode, stdout, stderr } = await runCapturedProcess(
    [
      "bash",
      "-c",
      // The exported key is compared only after tracing stops.
      `source "$1"; set -x; validate_tf_state_env; export_tf_state_env; validate_cloudflare_env; export_wrangler_env; set +x; [ "$AWS_SECRET_ACCESS_KEY" = state-secret-sentinel ] && echo validated`,
      "bash",
      script,
    ],
    {
      env: {
        PATH: process.env[pathKey] ?? "",
        TF_STATE_ACCESS_KEY_ID: "state-key-id-sentinel",
        TF_STATE_SECRET_ACCESS_KEY: "state-secret-sentinel",
        TF_VAR_cloudflare_api_token: "cloudflare-token-sentinel",
        TF_VAR_cloudflare_account_id: "account",
      },
    },
  );
  expect(exitCode, stderr).toBe(0);
  expect(stdout).toContain("validated");
  expect(stderr).toContain("+ validate_tf_state_env");
  expect(stderr).toContain("+ export_tf_state_env");
  for (const secret of ["state-secret-sentinel", "cloudflare-token-sentinel"]) {
    expect(stderr).not.toContain(secret);
  }
});
