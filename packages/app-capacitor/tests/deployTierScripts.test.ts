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
import { commitDeploymentFixture } from "./deploymentGit.testUtils";

interface TierFixture {
  readonly name: "staging" | "production";
  /** Tier argument the orchestrator passes to every step. */
  readonly tier: "staging" | "prod";
  readonly sourceScript: string;
  readonly commands: ReadonlyArray<readonly [name: string, path: string]>;
}

const fixtures: readonly TierFixture[] = [
  {
    name: "staging",
    tier: "staging",
    sourceScript: resolve(
      import.meta.dir,
      "../../../scripts/deploy/deployStaging.sh",
    ),
    commands: [
      ["workspace", "scripts/lib/prepareWorkspace.sh"],
      ["storage", "terraform/scripts/prepare-storage.sh"],
      ["postgres", "terraform/scripts/prepare-postgres.sh"],
      ["api", "packages/api/scripts/deployApi.sh"],
      ["edge", "terraform/scripts/run-edge-stack.sh"],
      ["api-verify", "packages/api/scripts/verifyApi.sh"],
      ["website", "scripts/deploy/deployStagingWebsite.sh"],
      ["metrics", "scripts/deploy/deployStagingMetrics.sh"],
      ["app-web", "packages/app-web/scripts/deployStagingAppWeb.sh"],
    ],
  },
  {
    name: "production",
    tier: "prod",
    sourceScript: resolve(
      import.meta.dir,
      "../../../scripts/deploy/deployProduction.sh",
    ),
    commands: [
      ["workspace", "scripts/lib/prepareWorkspace.sh"],
      ["storage", "terraform/scripts/prepare-storage.sh"],
      ["postgres", "terraform/scripts/prepare-postgres.sh"],
      ["api", "packages/api/scripts/deployApi.sh"],
      ["edge", "terraform/scripts/run-edge-stack.sh"],
      ["api-verify", "packages/api/scripts/verifyApi.sh"],
      ["website", "scripts/deploy/deployProductionWebsite.sh"],
      ["metrics", "scripts/deploy/deployProductionMetrics.sh"],
      ["app-web", "packages/app-web/scripts/deployProductionAppWeb.sh"],
    ],
  },
];

function environmentValue(name: string): string | undefined {
  return process.env[name];
}

const repoRoot = resolve(import.meta.dir, "../../..");
const fixtureSummary = JSON.parse(
  await Bun.file(
    resolve(repoRoot, "packages/metrics/src/fixtures/reviewsSummary.json"),
  ).text(),
) as Record<string, unknown>;

async function writeExecutable(path: string, source: string) {
  await mkdir(dirname(path), { recursive: true });
  await Bun.write(path, source);
  await chmod(path, 0o755);
}

for (const fixture of fixtures) {
  for (const flag of ["", "--skip-terraform"]) {
    test(`${fixture.name} deploy preserves ordering with ${flag || "all infrastructure"}`, async () => {
      const matrix = await mkdtemp(resolve(tmpdir(), "tearleads-deploy-tier-"));
      const root = resolve(matrix, "checkouts/tearleads");
      const script = resolve(root, `scripts/deploy/deploy-${fixture.name}.sh`);
      const logPath = resolve(root, "calls.log");

      try {
        await mkdir(resolve(root, "scripts/lib"), { recursive: true });
        await mkdir(dirname(script), { recursive: true });
        await cp(fixture.sourceScript, script);
        await cp(
          resolve(dirname(fixture.sourceScript), "../lib/stepTimings.sh"),
          resolve(root, "scripts/lib/stepTimings.sh"),
        );
        await cp(
          resolve(dirname(fixture.sourceScript), "deployTier.sh"),
          resolve(root, "scripts/deploy/deployTier.sh"),
        );
        await chmod(resolve(root, "scripts/deploy/deployTier.sh"), 0o755);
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
          DEPLOY_TIER_TEST_LOG: logPath,
        };
        const runSync = (extraArgs: string[]) =>
          Bun.spawnSync([script, ...extraArgs], { cwd: matrix, env: spawnEnv });
        const initial = runSync(flag ? [flag] : []);
        const stdout = initial.stdout.toString();
        const stderr = initial.stderr.toString();
        expect(initial.exitCode, stderr).toBe(0);
        if (flag) expect(stdout).toContain("skipped (--skip-terraform)");
        const realSummaryPath = (await Bun.file(summaryPath).exists())
          ? resolve(
              await realpath(matrix),
              "matrix-artifacts/reviews/summary.json",
            )
          : "";
        expect((await readFile(logPath, "utf8")).trim().split("\n")).toEqual([
          "workspace|",
          ...(flag
            ? []
            : [`storage|${fixture.tier}`, `postgres|${fixture.tier}`]),
          `api|${fixture.tier}`,
          "app-web|",
          ...(flag ? [] : [`edge|${fixture.tier} apply -auto-approve`]),
          `api-verify|${fixture.tier}`,
          `website|${flag ? "--skip-terraform" : ""}`,
          `metrics|${flag ? "--skip-terraform " : ""}--verified-reviews-summary ${realSummaryPath}`,
        ]);
        if (!flag) {
          // Missing reviews summary stops before workspace or any Terraform step.
          await rm(summaryPath);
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
          ).toContain("metrics|--skip-terraform --without-reviews");

          // Passing --verified-reviews-summary from an outer orchestrator skips re-checking
          // freshness even if the summary crossed the 36h wall after preflight.
          await Bun.write(
            summaryPath,
            JSON.stringify({
              ...fixtureSummary,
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
          ).toContain(
            `metrics|--skip-terraform --verified-reviews-summary ${realSummaryPath}`,
          );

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
    });
  }
}
