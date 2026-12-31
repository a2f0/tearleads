import { expect, test } from "bun:test";
import { chmod, cp, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { commitDeploymentFixture } from "./deploymentGit.testUtils";
import {
  reviewsFixtureSummary,
  seedMetricsFeedsPreflight,
} from "./metricsFeeds.testUtils";
import { writeExecutable } from "./support/shellScriptTestKit";

interface TierFixture {
  readonly name: "staging" | "production";
  /** Tier argument the orchestrator passes to every step. */
  readonly tier: "staging" | "prod";
  readonly sourceScript: string;
  readonly commands: ReadonlyArray<readonly [name: string, path: string]>;
}

const SHARED_DEPLOY_COMMANDS: ReadonlyArray<
  readonly [name: string, path: string]
> = [
  ["workspace", "scripts/lib/prepareWorkspace.sh"],
  ["storage", "terraform/scripts/prepare-storage.sh"],
  ["postgres", "terraform/scripts/prepare-postgres.sh"],
  ["api", "packages/api/scripts/deployApi.sh"],
  ["edge", "terraform/scripts/run-edge-stack.sh"],
  ["api-verify", "packages/api/scripts/verifyApi.sh"],
];

function tierFixture(
  name: "staging" | "production",
  tier: "staging" | "prod",
  pascal: "Staging" | "Production",
): TierFixture {
  return {
    name,
    tier,
    sourceScript: resolve(
      import.meta.dir,
      `../../../scripts/deploy/deploy${pascal}.sh`,
    ),
    commands: [
      ...SHARED_DEPLOY_COMMANDS,
      ["witness", `scripts/deploy/deploy${pascal}Witness.sh`],
      ["website", `scripts/deploy/deploy${pascal}Website.sh`],
      ["metrics", `scripts/deploy/deploy${pascal}Metrics.sh`],
      ["app-web", `packages/app-web/scripts/deploy${pascal}AppWeb.sh`],
    ],
  };
}

function expectedDeployCalls(
  tier: "staging" | "prod",
  flag: string,
  verifiedFlags: string,
  includeWitness: boolean,
): string[] {
  return [
    "workspace|",
    ...(flag ? [] : [`storage|${tier}`, `postgres|${tier}`]),
    ...(includeWitness ? [`witness|${flag ? "--skip-terraform" : ""}`] : []),
    `api|${tier}`,
    "app-web|",
    ...(flag ? [] : [`edge|${tier} apply -auto-approve`]),
    `api-verify|${tier}`,
    `website|${flag ? "--skip-terraform" : ""}`,
    `metrics|${flag ? "--skip-terraform " : ""}${verifiedFlags}`,
  ];
}

const fixtures: readonly TierFixture[] = [
  tierFixture("staging", "staging", "Staging"),
  tierFixture("production", "prod", "Production"),
];

function environmentValue(name: string): string | undefined {
  return process.env[name];
}

async function createDeployTierSandbox(fixture: TierFixture) {
  const matrix = await mkdtemp(resolve(tmpdir(), "tearleads-deploy-tier-"));
  const root = resolve(matrix, "checkouts/tearleads");
  const script = resolve(root, `scripts/deploy/deploy-${fixture.name}.sh`);
  const logPath = resolve(root, "calls.log");
  await mkdir(resolve(root, "scripts/lib"), { recursive: true });
  await mkdir(dirname(script), { recursive: true });
  await cp(fixture.sourceScript, script);
  for (const lib of ["stepTimings.sh", "secretsStore.sh"]) {
    await cp(
      resolve(dirname(fixture.sourceScript), `../lib/${lib}`),
      resolve(root, `scripts/lib/${lib}`),
    );
  }
  await cp(
    resolve(dirname(fixture.sourceScript), "deployTier.sh"),
    resolve(root, "scripts/deploy/deployTier.sh"),
  );
  await chmod(resolve(root, "scripts/deploy/deployTier.sh"), 0o755);
  const {
    summaryPath: realSummaryPath,
    ciPath: realCiPath,
    deliveryPath: realDeliveryPath,
  } = await seedMetricsFeedsPreflight(matrix, root);
  await chmod(script, 0o755);
  commitDeploymentFixture(matrix, "matrix");
  commitDeploymentFixture(root, fixture.name);
  for (const [name, path] of fixture.commands) {
    await writeExecutable(
      resolve(root, path),
      `#!/bin/sh\nprintf '%s|%s\\n' '${name}' "$*" >> "$DEPLOY_TIER_TEST_LOG"\n`,
    );
  }
  const spawnEnv = {
    ...process.env,
    PATH: environmentValue("PATH") ?? "",
    MATRIX_ARTIFACTS_DIR: "",
    REVIEWS_SUMMARY_PATH: "",
    CI_TIMINGS_PATH: "",
    DELIVERY_SUMMARY_PATH: "",
    NIGHTLY_PROBES_PATH: "",
    DEPLOY_TIER_TEST_LOG: logPath,
  };
  return {
    matrix,
    root,
    logPath,
    realSummaryPath,
    realCiPath,
    realDeliveryPath,
    verifiedFlags: `--verified-reviews-summary ${realSummaryPath} --verified-ci-summary ${realCiPath} --verified-delivery-summary ${realDeliveryPath}`,
    runSync: (extraArgs: string[]) =>
      Bun.spawnSync([script, ...extraArgs], { cwd: matrix, env: spawnEnv }),
  };
}

for (const fixture of fixtures) {
  for (const flag of ["", "--skip-terraform"]) {
    test(`${fixture.name} deploy preserves ordering with ${flag || "all infrastructure"}`, async () => {
      const sandbox = await createDeployTierSandbox(fixture);
      const {
        matrix,
        root,
        logPath,
        realSummaryPath,
        realCiPath,
        realDeliveryPath,
        verifiedFlags,
        runSync,
      } = sandbox;
      try {
        const initial = runSync(flag ? [flag] : []);
        const stdout = initial.stdout.toString();
        const stderr = initial.stderr.toString();
        expect(initial.exitCode, stderr).toBe(0);
        if (flag) expect(stdout).toContain("skipped (--skip-terraform)");
        expect((await readFile(logPath, "utf8")).trim().split("\n")).toEqual(
          expectedDeployCalls(fixture.tier, flag, verifiedFlags, false),
        );

        if (!flag) {
          // Missing reviews summary stops before workspace or any Terraform step.
          await rm(realSummaryPath);
          await rm(logPath);
          const missingReviews = runSync([]);
          expect(missingReviews.exitCode).toBe(1);
          expect(missingReviews.stderr.toString()).toContain(
            "Reviews summary not found",
          );
          expect(await Bun.file(logPath).exists()).toBe(false);

          // --without-reviews bypasses preflight and forwards to the metrics step.
          const withoutReviews = runSync([
            "--skip-terraform",
            "--without-reviews",
          ]);
          expect(
            withoutReviews.exitCode,
            withoutReviews.stderr.toString(),
          ).toBe(0);
          expect(
            (await readFile(logPath, "utf8")).trim().split("\n"),
          ).toContain(
            `metrics|--skip-terraform --without-reviews --verified-ci-summary ${realCiPath} --verified-delivery-summary ${realDeliveryPath}`,
          );

          // Passing --verified-reviews-summary from an outer orchestrator skips re-checking
          // freshness even if the summary crossed the 36h wall after preflight.
          await Bun.write(
            realSummaryPath,
            JSON.stringify({
              ...reviewsFixtureSummary,
              generatedAt: new Date(Date.now() - 48 * 3_600_000).toISOString(),
            }),
          );
          await rm(logPath);
          const preflightedStale = runSync([
            "--skip-terraform",
            "--verified-reviews-summary",
            realSummaryPath,
          ]);
          expect(
            preflightedStale.exitCode,
            preflightedStale.stderr.toString(),
          ).toBe(0);
          expect(
            (await readFile(logPath, "utf8")).trim().split("\n"),
          ).toContain(`metrics|--skip-terraform ${verifiedFlags}`);

          await rm(resolve(root, ".git"), { recursive: true });
          await rm(logPath);
          const rejected = runSync(["--without-reviews"]);
          expect(rejected.exitCode).toBe(1);
          expect(rejected.stderr.toString()).toContain(
            "requires its own Git checkout",
          );
          expect(await Bun.file(logPath).exists()).toBe(false);
        }
      } finally {
        await rm(matrix, { recursive: true, force: true });
      }
    }, 15_000);
  }

  test(`${fixture.name} deploy runs witness before api when witness.env exists`, async () => {
    const sandbox = await createDeployTierSandbox(fixture);
    try {
      await mkdir(resolve(sandbox.root, `.secrets/${fixture.tier}`), {
        recursive: true,
      });
      await Bun.write(
        resolve(sandbox.root, `.secrets/${fixture.tier}/witness.env`),
        "export WITNESS_SLOTS_JSON='[]'\n",
      );
      for (const flag of ["", "--skip-terraform"]) {
        await rm(sandbox.logPath, { force: true });
        const result = sandbox.runSync(flag ? [flag] : []);
        expect(result.exitCode, result.stderr.toString()).toBe(0);
        expect(
          (await readFile(sandbox.logPath, "utf8")).trim().split("\n"),
        ).toEqual(
          expectedDeployCalls(fixture.tier, flag, sandbox.verifiedFlags, true),
        );
      }
    } finally {
      await rm(sandbox.matrix, { recursive: true, force: true });
    }
  }, 15_000);
}
