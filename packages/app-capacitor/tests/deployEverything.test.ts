import { expect, test } from "bun:test";
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";

const repoRoot = resolve(import.meta.dir, "../../..");
const sourceScript = resolve(repoRoot, "scripts/deploy/deployEverything.sh");
const uploadAllScript = resolve(
  repoRoot,
  "scripts/release/uploadAllReleases.sh",
);
const commonScript = resolve(repoRoot, "terraform/scripts/common.sh");
const fixtureSummary = JSON.parse(
  await Bun.file(
    resolve(repoRoot, "packages/metrics/src/fixtures/reviewsSummary.json"),
  ).text(),
) as Record<string, unknown>;

const commandPaths = [
  "scripts/deploy/deployStaging.sh",
  "scripts/release/uploadIosStagingRelease.sh",
  "scripts/release/uploadAndroidStagingRelease.sh",
  "scripts/deploy/deployProduction.sh",
  "scripts/release/uploadIosRelease.sh",
  "scripts/release/uploadAndroidRelease.sh",
] as const;

interface HarnessRun {
  readonly exitCode: number;
  readonly stderr: string;
  readonly calls: readonly string[];
  readonly root: string;
}

function environmentValue(name: string): string | undefined {
  return process.env[name];
}

async function writeExecutable(path: string, source: string) {
  await mkdir(dirname(path), { recursive: true });
  await Bun.write(path, source);
  await chmod(path, 0o755);
}

async function seedReviewsPreflight(
  matrix: string,
  root: string,
  withSummary: boolean,
): Promise<void> {
  for (const rel of [
    "packages/metrics/scripts/checkReviewsSummary.sh",
    "packages/metrics/scripts/validateReviewsSummary.ts",
    "packages/metrics/src/reviews.ts",
    "packages/metrics/src/reviewsFields.ts",
    "packages/metrics/src/reviewsTypes.ts",
    "packages/metrics/src/reviewsV2.ts",
  ]) {
    await mkdir(dirname(resolve(root, rel)), { recursive: true });
    await cp(resolve(repoRoot, rel), resolve(root, rel));
  }
  await chmod(
    resolve(root, "packages/metrics/scripts/checkReviewsSummary.sh"),
    0o755,
  );
  if (withSummary) {
    const summaryPath = resolve(
      matrix,
      "matrix-artifacts/reviews/summary.json",
    );
    await mkdir(dirname(summaryPath), { recursive: true });
    await Bun.write(
      summaryPath,
      JSON.stringify({
        ...fixtureSummary,
        generatedAt: new Date().toISOString(),
      }),
    );
  }
}

async function runOrchestratorHarness(options: {
  readonly source: string;
  readonly destRel: string;
  readonly args?: readonly string[];
  readonly failAt?: string;
  readonly withSummary?: boolean;
}): Promise<HarnessRun> {
  const matrix = await mkdtemp(
    resolve(tmpdir(), "tearleads-deploy-everything-"),
  );
  const root = resolve(matrix, "checkouts/tearleads");
  const script = resolve(root, options.destRel);
  const logPath = resolve(root, "calls.log");

  await mkdir(resolve(root, "scripts/lib"), { recursive: true });
  await mkdir(dirname(script), { recursive: true });
  await cp(options.source, script);
  await cp(
    resolve(repoRoot, "scripts/lib/stepTimings.sh"),
    resolve(root, "scripts/lib/stepTimings.sh"),
  );
  await chmod(script, 0o755);
  await seedReviewsPreflight(matrix, root, options.withSummary ?? true);
  for (const path of commandPaths) {
    await writeExecutable(
      resolve(root, path),
      [
        "#!/bin/sh",
        `printf '%s|%s|%s\\n' "$(basename "$0")" "$PWD" "$*" >> "$DEPLOY_EVERYTHING_LOG"`,
        `[ "$(basename "$0")" != "\${DEPLOY_EVERYTHING_FAIL_AT:-}" ] || exit 9`,
      ].join("\n"),
    );
  }

  try {
    const child = Bun.spawn([script, ...(options.args ?? [])], {
      cwd: tmpdir(),
      env: {
        ...process.env,
        PATH: environmentValue("PATH") ?? "",
        MATRIX_ARTIFACTS_DIR: "",
        REVIEWS_SUMMARY_PATH: "",
        DEPLOY_EVERYTHING_LOG: logPath,
        DEPLOY_EVERYTHING_FAIL_AT: options.failAt ?? "",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, stderr] = await Promise.all([
      child.exited,
      new Response(child.stderr).text(),
    ]);
    const calls = (await readFile(logPath, "utf8").catch(() => ""))
      .split("\n")
      .filter(Boolean);
    return { exitCode, stderr, calls, root: await realpath(root) };
  } finally {
    await rm(matrix, { recursive: true, force: true });
  }
}

test("runs every release in promotion order from the repository root", async () => {
  const run = await runOrchestratorHarness({
    source: sourceScript,
    destRel: "scripts/deploy/deployEverything.sh",
  });
  expect(run.exitCode, run.stderr).toBe(0);
  expect(run.calls.map((call) => call.split("|")[0])).toEqual([
    "deployStaging.sh",
    "uploadIosStagingRelease.sh",
    "uploadAndroidStagingRelease.sh",
    "deployProduction.sh",
    "uploadIosRelease.sh",
    "uploadAndroidRelease.sh",
  ]);
  const workingDirectories = new Set(
    run.calls.map((call) => call.split("|")[1]),
  );
  expect(workingDirectories).toEqual(new Set([run.root]));
});

test("stops at the first failing release command", async () => {
  const run = await runOrchestratorHarness({
    source: sourceScript,
    destRel: "scripts/deploy/deployEverything.sh",
    failAt: "uploadAndroidStagingRelease.sh",
  });
  expect(run.exitCode).not.toBe(0);
  expect(run.calls.map((call) => call.split("|")[0])).toEqual([
    "deployStaging.sh",
    "uploadIosStagingRelease.sh",
    "uploadAndroidStagingRelease.sh",
  ]);
});

test("deployEverything and uploadAllReleases preflight reviews summary and forward --without-reviews", async () => {
  for (const [destRel, source, expectedArgs] of [
    ["scripts/deploy/deployEverything.sh", sourceScript, "--without-reviews"],
    [
      "scripts/release/uploadAllReleases.sh",
      uploadAllScript,
      "--skip-terraform --without-reviews",
    ],
  ] as const) {
    const missing = await runOrchestratorHarness({
      source,
      destRel,
      withSummary: false,
    });
    expect(missing.exitCode).toBe(1);
    expect(missing.stderr).toContain("Reviews summary not found");
    expect(missing.calls).toEqual([]);

    const optOut = await runOrchestratorHarness({
      source,
      destRel,
      args: ["--without-reviews"],
      withSummary: false,
    });
    expect(optOut.exitCode, optOut.stderr).toBe(0);
    const tierCalls = optOut.calls.filter(
      (call) =>
        call.startsWith("deployStaging.sh|") ||
        call.startsWith("deployProduction.sh|"),
    );
    expect(tierCalls.map((call) => call.split("|")[2])).toEqual([
      expectedArgs,
      expectedArgs,
    ]);

    // When a fresh summary exists, both staging and production receive the
    // single preflighted --verified-reviews-summary path so aging past 36h
    // between steps never aborts production after staging or store uploads.
    const verifiedRun = await runOrchestratorHarness({
      source,
      destRel,
      withSummary: true,
    });
    expect(verifiedRun.exitCode, verifiedRun.stderr).toBe(0);
    const verifiedTierCalls = verifiedRun.calls.filter(
      (call) =>
        call.startsWith("deployStaging.sh|") ||
        call.startsWith("deployProduction.sh|"),
    );
    for (const call of verifiedTierCalls) {
      expect(call.split("|")[2]).toContain("--verified-reviews-summary ");
      expect(call.split("|")[2]).toContain(
        "/matrix-artifacts/reviews/summary.json",
      );
    }
  }
});

test("secret loading layers tier files and rejects broken sources", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "tearleads-common-env-"));
  for (const tier of ["staging", "prod"])
    await mkdir(resolve(root, ".secrets", tier), { recursive: true });
  await Bun.write(
    resolve(root, ".secrets/staging/shared.env"),
    "unset TF_VAR_stale\nTF_VAR_shared=value\nTF_VAR_layered=shared\n",
  );
  await Bun.write(
    resolve(root, ".secrets/staging/app.env"),
    "TF_VAR_tier=staging\nTF_VAR_layered=app\n",
  );
  await Bun.write(
    resolve(root, ".secrets/staging/worker.env"),
    "export DOCUMENT_SYNC_CURSOR_HMAC_KEY=generated-worker-secret\n",
  );
  await Bun.write(
    resolve(root, ".secrets/prod/shared.env"),
    "TF_VAR_prod_shared=loaded\n",
  );
  await Bun.write(
    resolve(root, ".secrets/prod/app.env"),
    "TF_VAR_prod_app=loaded\n",
  );
  try {
    const child = Bun.spawn(
      [
        "bash",
        "-c",
        [
          'source "$1"',
          "get_repo_root() { printf '%s\\n' \"$COMMON_TEST_ROOT\"; }",
          "export TF_VAR_stale=stale",
          "load_secrets_env staging",
          `if [[ -n "\${TF_VAR_stale+x}" ]]; then exit 98; fi`,
          `if [[ -n "\${TF_VAR_prod_shared+x}" ]]; then exit 95; fi`,
          'printf \'%s|%s|%s|%s\\n\' "$TF_VAR_shared" "$TF_VAR_tier" "$TF_VAR_layered" "$DOCUMENT_SYNC_CURSOR_HMAC_KEY"',
          "load_secrets_env",
          `if [[ -n "\${TF_VAR_prod_app+x}" ]]; then exit 96; fi`,
          "printf 'no-tier:%s\\n' \"$TF_VAR_prod_shared\"",
          "if load_secrets_env unknown; then exit 91; fi",
          "printf '%s\\n' unknown-tier-rejected",
          "printf '%s\\n' false TF_VAR_after=loaded > \"$COMMON_TEST_ROOT/.secrets/staging/shared.env\"",
          "unset TF_VAR_after",
          "if load_secrets_env staging; then exit 93; fi",
          `if [[ -n "\${TF_VAR_after:-}" ]]; then exit 97; fi`,
          "printf '%s\\n' source-command-failure-rejected",
          "printf '%s\\n' 'TF_VAR_missing=$COMMON_TEST_MISSING' TF_VAR_after_missing=loaded > \"$COMMON_TEST_ROOT/.secrets/staging/shared.env\"",
          "unset COMMON_TEST_MISSING TF_VAR_after_missing",
          "if load_secrets_env staging; then exit 99; fi",
          `if [[ -n "\${TF_VAR_after_missing:-}" ]]; then exit 100; fi`,
          "printf '%s\\n' nounset-failure-rejected",
          "printf '%s\\n' 'false | true' TF_VAR_after_pipeline=loaded > \"$COMMON_TEST_ROOT/.secrets/staging/shared.env\"",
          "unset TF_VAR_after_pipeline",
          "if load_secrets_env staging; then exit 101; fi",
          `if [[ -n "\${TF_VAR_after_pipeline:-}" ]]; then exit 102; fi`,
          "printf '%s\\n' pipeline-failure-rejected",
          "original_path=$PATH",
          "printf '%s\\n' PATH=/definitely/missing TF_VAR_path_snapshot=loaded > \"$COMMON_TEST_ROOT/.secrets/staging/shared.env\"",
          "unset TF_VAR_path_snapshot",
          '_source_env_file "$COMMON_TEST_ROOT/.secrets/staging/shared.env"',
          "path_snapshot_value=$TF_VAR_path_snapshot",
          "PATH=$original_path",
          "export PATH",
          "printf 'path-snapshot:%s\\n' \"$path_snapshot_value\"",
          'rm "$COMMON_TEST_ROOT/.secrets/staging/shared.env"',
          'mkdir "$COMMON_TEST_ROOT/.secrets/staging/shared.env"',
          "if load_secrets_env staging; then exit 94; fi",
          "printf '%s\\n' source-failure-rejected",
        ].join("\n"),
        "bash",
        commonScript,
      ],
      {
        env: { ...process.env, COMMON_TEST_ROOT: root },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(exitCode, stderr).toBe(0);
    expect(stdout.trim().split("\n")).toEqual([
      "value|staging|app|generated-worker-secret",
      "no-tier:loaded",
      "unknown-tier-rejected",
      "source-command-failure-rejected",
      "nounset-failure-rejected",
      "pipeline-failure-rejected",
      "path-snapshot:loaded",
      "source-failure-rejected",
    ]);
    expect(stderr).toContain("Unknown deployment tier: unknown");
    expect(stderr).toContain("exists but is not a regular file");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
