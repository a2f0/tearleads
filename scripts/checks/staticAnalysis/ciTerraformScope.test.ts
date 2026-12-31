import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { ciScopes } from "../ciPolicy";

const repoRoot = resolve(import.meta.dir, "../../..");

const terraformCases: readonly [path: string, expected: boolean][] = [
  ["terraform/main.tf", true],
  ["terraform/stacks/prod/edge/main.tf", true],
  [".tflint.hcl", true],
  ["scripts/checks/checkTerraform.sh", true],
  ["scripts/checks/checkInfrastructureParity.sh", true],
  ["scripts/checks/checkDownloadsDeployment.sh", true],
  ["scripts/checks/checkStorageDeployment.sh", true],
  ["scripts/deploy/deployStaging.sh", true],
  ["scripts/deploy/deployProduction.sh", true],
  ["scripts/deploy/deployTier.sh", true],
  ["scripts/deploy/destroyStaging.sh", true],
  ["packages/api/scripts/deployApi.sh", true],
  ["packages/api/scripts/destroyApi.sh", true],
  ["packages/api/wrangler.jsonc", true],
  ["packages/app-web/scripts/deployAppWeb.sh", true],
  ["packages/app-web/wrangler.app.jsonc", true],
  ["packages/app-web/wrangler.demo.jsonc", true],
  ["packages/metrics/scripts/deployMetrics.sh", true],
  ["packages/metrics/wrangler.jsonc", true],
  ["packages/website/scripts/deployWebsite.sh", true],
  ["packages/witness/scripts/deployWitness.sh", true],
  ["packages/witness/scripts/destroyWitness.sh", true],
  ["packages/witness/wrangler.jsonc", true],
  ["terraform/stacks/prod/witness/main.tf", true],
  ["scripts/architecture/subsystems.ts", false],
  ["scripts/checks/duplicationBaseline.json", false],
  ["scripts/checks/sourceShapeBaseline.json", false],
  ["scripts/testing/runE2e.ts", false],
  ["scripts/lib/checkRoot.ts", false],
  ["packages/core/scripts/profileWasmSize.ts", false],
  ["packages/app-web/scripts/runE2e.ts", false],
  ["packages/app-web/scripts/deployAppWeb.test.ts", false],
  ["packages/metrics/scripts/collectLines.ts", false],
  ["packages/app-electrobun/scripts/releaseMacos.sh", false],
];

test("terraform scope matches infrastructure, deploy, and wrangler paths only", () => {
  for (const [path, expected] of terraformCases) {
    expect(ciScopes([path]).terraform, path).toBe(expected);
  }
});

async function assertTerraformFilesExistAndMatch(
  paths: ReadonlySet<string>,
  minCount: number,
) {
  expect(paths.size).toBeGreaterThanOrEqual(minCount);
  for (const path of paths) {
    expect(await Bun.file(`${repoRoot}/${path}`).exists(), path).toBe(true);
    expect(ciScopes([path]).terraform, path).toBe(true);
  }
}

test("every helper called by checkTerraform.sh and non-terraform file read by checkInfrastructureParity.sh triggers terraform", async () => {
  const terraformScript = await Bun.file(
    `${repoRoot}/scripts/checks/checkTerraform.sh`,
  ).text();
  const helperRefs = new Set(
    [
      ...terraformScript.matchAll(
        /(?:\$SCRIPT_DIR|\$\{SCRIPT_DIR\})\/([A-Za-z0-9._/-]+\.sh)/g,
      ),
    ]
      .map((match) => match[1])
      .filter((raw): raw is string => Boolean(raw))
      .map((raw) => `scripts/checks/${raw}`),
  );
  await assertTerraformFilesExistAndMatch(helperRefs, 3);

  const parityScript = await Bun.file(
    `${repoRoot}/scripts/checks/checkInfrastructureParity.sh`,
  ).text();
  const repoRelativeRefs = new Set(
    [
      ...parityScript.matchAll(
        /(?:\$REPO_ROOT|\$\{REPO_ROOT\})\/((?:scripts|packages)\/[A-Za-z0-9._/$-]+)/g,
      ),
    ]
      .map((match) => match[1])
      .filter((raw): raw is string => Boolean(raw))
      .flatMap((raw) =>
        raw.includes("$variant")
          ? ["app", "demo"].map((variant) =>
              raw.replaceAll("$variant", variant),
            )
          : [raw],
      ),
  );
  await assertTerraformFilesExistAndMatch(repoRelativeRefs, 8);
});
