import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import {
  copyRepoPaths,
  METRICS_FEED_FIXTURES,
  METRICS_PREFLIGHT_PATHS,
  seedExternalFeed,
  type TestFeedMode,
  writeExecutableScript,
} from "../src/metricsDeploy.testUtils";

// Production metrics deploy runs spawn nested bash + bun preflight validators;
// give each subprocess test headroom under concurrent Turbo CI load.
const SCRIPT_TEST_TIMEOUT_MS = 15_000;
const scriptTest = (name: string, fn: () => Promise<void>) =>
  test(name, fn, SCRIPT_TEST_TIMEOUT_MS);

interface MetricsFixture {
  readonly matrix: string;
  readonly root: string;
  readonly reviewsPath: string;
  readonly log: string;
  readonly reviewsEnvLog: string;
}

let fixtureMatrix: string | null = null;
let fixture: MetricsFixture | null = null;

beforeAll(async () => {
  const matrix = await realpath(
    await mkdtemp(resolve(tmpdir(), "tearleads-metrics-deploy-")),
  );
  fixtureMatrix = matrix;
  const root = resolve(matrix, "checkouts/tearleads");

  await seedExternalFeed(
    resolve(matrix, "matrix-artifacts/tearleads/ci-timings.json"),
    "fresh",
    METRICS_FEED_FIXTURES.ci,
  );
  await seedExternalFeed(
    resolve(matrix, "matrix-artifacts/tearleads/delivery.json"),
    "fresh",
    METRICS_FEED_FIXTURES.delivery,
  );
  await copyRepoPaths(root, [
    ...METRICS_PREFLIGHT_PATHS,
    "packages/metrics/scripts/deployMetrics.sh",
    "packages/metrics/scripts/destroyMetrics.sh",
    "scripts/deploy/deployStagingMetrics.sh",
    "scripts/deploy/deployProductionMetrics.sh",
    "terraform/scripts/destroy-stack.sh",
    "terraform/scripts/teardownGuard.sh",
    "terraform/scripts/workerTeardown.sh",
    "terraform/scripts/tierCloudflareDomainStack.sh",
    "terraform/scripts/run-metrics-stack.sh",
    "terraform/stacks/staging/metrics",
    "terraform/stacks/prod/metrics",
  ]);
  for (const cwd of [matrix, root]) {
    expect(
      Bun.spawnSync(["git", "init", "--quiet"], {
        cwd,
        env: { PATH: "/usr/bin:/bin" },
      }).exitCode,
    ).toBe(0);
  }
  await writeExecutableScript(
    resolve(root, "terraform/scripts/common.sh"),
    [
      'load_secrets_env() { echo "secrets|$1" >> "$METRICS_TEST_LOG"; }',
      'validate_cloudflare_env() { [ "$METRICS_TEST_FAILURE" != credentials ] || exit 7; }',
      "validate_domain_env() { :; }",
      'validate_tf_state_env() { echo state-check >> "$METRICS_TEST_LOG"; }',
      'export_tf_state_env() { echo state >> "$METRICS_TEST_LOG"; }',
    ].join("\n"),
  );
  await writeExecutableScript(
    resolve(root, "bin/bun"),
    [
      "#!/bin/sh",
      'case "$1" in *validateReviewsSummary.ts|*validateExternalFeed.ts) exec "$REAL_BUN" "$@" ;; esac',
      '[ "$CLOUDFLARE_API_TOKEN" = fixture-token ] || exit 11',
      '[ "$CLOUDFLARE_ACCOUNT_ID" = fixture-account ] || exit 12',
      'printf "bun|%s|%s\\n" "$*" "$PUBLIC_ENVIRONMENT" >> "$METRICS_TEST_LOG"',
      'printf "%s\\n" "$REVIEWS_SUMMARY_PATH" > "$METRICS_REVIEWS_ENV_LOG"',
      'case "$METRICS_TEST_FAILURE:$*" in "build:run build"|"upload:run deploy:assets"*) exit 8 ;; esac',
    ].join("\n"),
  );
  await writeExecutableScript(
    resolve(root, "bin/terraform"),
    [
      "#!/bin/sh",
      'printf "terraform|%s|%s\\n" "$*" "$TF_VAR_deployment_tier" >> "$METRICS_TEST_LOG"',
      'case "$METRICS_TEST_FAILURE:$*" in terraform:*apply*|terraform:*destroy*) exit 9 ;; esac',
    ].join("\n"),
  );

  fixture = {
    matrix,
    root,
    reviewsPath: resolve(matrix, "matrix-artifacts/reviews/summary.json"),
    log: resolve(root, "calls.log"),
    reviewsEnvLog: resolve(root, "reviews-env.log"),
  };
}, SCRIPT_TEST_TIMEOUT_MS);

afterAll(async () => {
  if (fixtureMatrix) {
    await rm(fixtureMatrix, { recursive: true, force: true });
    fixtureMatrix = null;
    fixture = null;
  }
});

async function runMetricsScript(
  script: string,
  args: readonly string[] = [],
  failure = "",
  teardownAuthorization = "",
  reviewsSummaryMode: TestFeedMode = "fresh",
  extraEnv: Record<string, string> = {},
) {
  if (!fixture) {
    throw new Error("metrics deployment test fixture not initialized");
  }
  const { matrix, root, reviewsPath, log, reviewsEnvLog } = fixture;

  await Promise.all([
    rm(reviewsPath, { force: true }),
    rm(log, { force: true }),
    rm(reviewsEnvLog, { force: true }),
  ]);
  await seedExternalFeed(
    reviewsPath,
    reviewsSummaryMode,
    METRICS_FEED_FIXTURES.reviews,
  );

  const child = Bun.spawn(
    ["bash", `./checkouts/tearleads/${script}`, ...args],
    {
      cwd: matrix,
      env: {
        PATH: `${root}/bin:/usr/bin:/bin`,
        REAL_BUN: process.execPath,
        METRICS_TEST_LOG: log,
        METRICS_REVIEWS_ENV_LOG: reviewsEnvLog,
        METRICS_TEST_FAILURE: failure,
        TEARLEADS_TEARDOWN_TIER: teardownAuthorization,
        TF_VAR_cloudflare_api_token: "fixture-token",
        TF_VAR_cloudflare_account_id: "fixture-account",
        PUBLIC_ENVIRONMENT: "",
        ...extraEnv,
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  const calls = (await Bun.file(log).exists())
    ? (await Bun.file(log).text()).trim().replaceAll(root, "ROOT").split("\n")
    : [];
  const seenReviewsSummaryPath = (await Bun.file(reviewsEnvLog).exists())
    ? (await Bun.file(reviewsEnvLog).text()).trim()
    : "";
  expect(stdout + stderr).not.toContain("fixture-token");
  return { exitCode, stdout, stderr, calls, seenReviewsSummaryPath, matrix };
}

for (const [label, tier, environment] of [
  ["Staging", "staging", "staging"],
  ["Production", "prod", "production"],
] as const) {
  const script = `scripts/deploy/deploy${label}Metrics.sh`;

  scriptTest(
    `${tier} builds, deploys assets, then applies metrics Terraform stack`,
    async () => {
      const result = await runMetricsScript(script);
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.calls).toEqual([
        `secrets|${tier}`,
        "state-check",
        `bun|run build|${environment}`,
        `bun|run deploy:assets --env ${tier}|${environment}`,
        `secrets|${tier}`,
        "state",
        `terraform|-chdir=ROOT/terraform/stacks/${tier}/metrics init -input=false -reconfigure|${tier}`,
        `terraform|-chdir=ROOT/terraform/stacks/${tier}/metrics apply -input=false -auto-approve|${tier}`,
      ]);
    },
  );

  scriptTest(`${tier} supports --skip-terraform and --dry-run`, async () => {
    const skipped = await runMetricsScript(script, ["--skip-terraform"]);
    expect(skipped.exitCode, skipped.stderr).toBe(0);
    expect(skipped.calls.some((call) => call.startsWith("terraform|"))).toBe(
      false,
    );

    const dry = await runMetricsScript(script, ["--dry-run"]);
    expect(dry.exitCode, dry.stderr).toBe(0);
    expect(dry.calls).toContain(
      `bun|run deploy:assets --env ${tier} --dry-run|${environment}`,
    );
    expect(dry.calls).toContain(
      `terraform|-chdir=ROOT/terraform/stacks/${tier}/metrics plan -input=false|${tier}`,
    );
  });

  for (const failure of ["credentials", "build", "upload"]) {
    scriptTest(
      `${tier} ${failure} failure stops before Terraform`,
      async () => {
        const result = await runMetricsScript(script, [], failure);
        expect(result.exitCode).not.toBe(0);
        expect(result.calls.some((call) => call.startsWith("terraform|"))).toBe(
          false,
        );
      },
    );
  }
}

scriptTest(
  "rejects unsupported deployMetrics arguments and prod direct destroy",
  async () => {
    const badArg = await runMetricsScript(
      "packages/metrics/scripts/deployMetrics.sh",
      ["staging", "--bogus"],
    );
    expect(badArg.exitCode).toBe(1);

    const badTier = await runMetricsScript(
      "terraform/scripts/run-metrics-stack.sh",
      ["qa", "plan"],
    );
    expect(badTier.exitCode).toBe(1);

    const refusedProdDestroy = await runMetricsScript(
      "terraform/scripts/run-metrics-stack.sh",
      ["prod", "destroy"],
    );
    expect(refusedProdDestroy.exitCode).toBe(1);
    expect(refusedProdDestroy.stderr).toContain("cannot be destroyed");
    expect(refusedProdDestroy.calls).toEqual([]);
  },
);

const runProdSkipTerraform = (
  mode: TestFeedMode,
  extraArgs: readonly string[] = [],
  extraEnv: Record<string, string> = {},
) =>
  runMetricsScript(
    "scripts/deploy/deployProductionMetrics.sh",
    ["--skip-terraform", ...extraArgs],
    "",
    "",
    mode,
    extraEnv,
  );

scriptTest(
  "deployMetrics fails closed on missing or stale reviews summary unless --without-reviews is passed",
  async () => {
    const missing = await runProdSkipTerraform("missing");
    expect(missing.exitCode).toBe(1);
    expect(missing.stderr).toContain("Reviews summary not found");
    expect(missing.calls).toEqual([]);

    const stale = await runProdSkipTerraform("stale");
    expect(stale.exitCode).toBe(1);
    expect(stale.stderr).toContain("is stale");
    expect(stale.calls).toEqual([]);

    const optOut = await runProdSkipTerraform(
      "missing",
      ["--without-reviews"],
      {
        REVIEWS_SUMMARY_PATH: "/tmp/should-be-cleared.json",
      },
    );
    expect(optOut.exitCode, optOut.stderr).toBe(0);
    expect(optOut.calls).toContain("bun|run build|production");
    expect(optOut.seenReviewsSummaryPath).toBe("");

    // Relative REVIEWS_SUMMARY_PATH is resolved to an absolute path before `cd packages/metrics`.
    const relRun = await runProdSkipTerraform("fresh", [], {
      REVIEWS_SUMMARY_PATH: "matrix-artifacts/reviews/summary.json",
    });
    expect(relRun.exitCode, relRun.stderr).toBe(0);
    expect(relRun.seenReviewsSummaryPath).toBe(
      `${relRun.matrix}/matrix-artifacts/reviews/summary.json`,
    );
  },
);

scriptTest(
  "deployMetrics rejects stale generatedAt, malformed JSON, bad MATRIX_ARTIFACTS_DIR, and honors --verified-reviews-summary",
  async () => {
    // Fresh mtime with stale generatedAt fails closed during preflight before secrets or build.
    const staleGeneratedAt = await runProdSkipTerraform("stale-generated-at");
    expect(staleGeneratedAt.exitCode).toBe(1);
    expect(staleGeneratedAt.stderr).toContain("is stale");
    expect(staleGeneratedAt.calls).toEqual([]);

    // Malformed summary JSON fails closed during preflight before secrets or build.
    const malformed = await runProdSkipTerraform("malformed");
    expect(malformed.exitCode).toBe(1);
    expect(malformed.stderr).toContain("Unexpected field");
    expect(malformed.calls).toEqual([]);

    // Explicit MATRIX_ARTIFACTS_DIR without a summary fails closed instead of falling back to sibling store.
    const explicitMissing = await runProdSkipTerraform("fresh", [], {
      MATRIX_ARTIFACTS_DIR: "/nonexistent-matrix-artifacts-dir",
    });
    expect(explicitMissing.exitCode).toBe(1);
    expect(explicitMissing.stderr).toContain("Reviews summary not found");
    expect(explicitMissing.calls).toEqual([]);

    // --verified-reviews-summary trusts an orchestrator's earlier freshness check even if age crossed 36h,
    // while still schema-validating the file before building.
    const verifiedArgs = [
      "--verified-reviews-summary",
      "matrix-artifacts/reviews/summary.json",
    ];
    const preflightedStale = await runProdSkipTerraform(
      "stale-generated-at",
      verifiedArgs,
    );
    expect(preflightedStale.exitCode, preflightedStale.stderr).toBe(0);
    expect(preflightedStale.calls).toContain("bun|run build|production");

    const preflightedMalformed = await runProdSkipTerraform(
      "malformed",
      verifiedArgs,
    );
    expect(preflightedMalformed.exitCode).toBe(1);
    expect(preflightedMalformed.stderr).toContain("Unexpected field");
    expect(preflightedMalformed.calls).toEqual([]);
  },
);

scriptTest(
  "destroyMetrics enforces production teardown guard and tears down domain before Worker",
  async () => {
    const refused = await runMetricsScript(
      "packages/metrics/scripts/destroyMetrics.sh",
      ["prod"],
    );
    expect(refused.exitCode).toBe(1);
    expect(refused.calls).toEqual([]);

    const allowed = await runMetricsScript(
      "packages/metrics/scripts/destroyMetrics.sh",
      ["prod"],
      "",
      "prod",
    );
    expect(allowed.exitCode, allowed.stderr).toBe(0);
    const planIdx = allowed.calls.findIndex((call) =>
      call.includes("plan -input=false -destroy"),
    );
    const applyIdx = allowed.calls.findIndex(
      (call) =>
        call.includes("apply -input=false") && call.includes("destroy.tfplan"),
    );
    const destroyWorkerIdx = allowed.calls.indexOf(
      "bun|run destroy:assets --env prod --force|",
    );
    expect(planIdx).toBeGreaterThanOrEqual(0);
    expect(applyIdx).toBeGreaterThan(planIdx);
    expect(destroyWorkerIdx).toBeGreaterThan(applyIdx);
  },
);
