import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { ciScopes } from "../ciPolicy";

const repoRoot = resolve(import.meta.dir, "../../..");

test("terraform scope selects infrastructure, parity scripts, deploy scripts, and wrangler configs", () => {
  for (const path of [
    "terraform/main.tf",
    "terraform/stacks/prod/edge/main.tf",
    ".tflint.hcl",
    "scripts/checks/checkTerraform.sh",
    "scripts/checks/checkInfrastructureParity.sh",
    "scripts/checks/checkDownloadsDeployment.sh",
    "scripts/deploy/deployStaging.sh",
    "scripts/deploy/deployProduction.sh",
    "scripts/deploy/deployTier.sh",
    "scripts/deploy/destroyStaging.sh",
    "packages/api/scripts/deployApi.sh",
    "packages/api/scripts/destroyApi.sh",
    "packages/api/wrangler.jsonc",
    "packages/app-web/scripts/deployAppWeb.sh",
    "packages/app-web/wrangler.app.jsonc",
    "packages/app-web/wrangler.demo.jsonc",
    "packages/metrics/scripts/deployMetrics.sh",
    "packages/metrics/wrangler.jsonc",
    "packages/website/scripts/deployWebsite.sh",
  ]) {
    expect(ciScopes([path]).terraform, path).toBe(true);
  }
});

test("terraform scope ignores unrelated scripts outside deploy and terraform parity", () => {
  for (const path of [
    "scripts/architecture/subsystems.ts",
    "scripts/checks/duplicationBaseline.json",
    "scripts/checks/sourceShapeBaseline.json",
    "scripts/testing/runE2e.ts",
    "scripts/lib/checkRoot.ts",
    "packages/core/scripts/profileWasmSize.ts",
    "packages/app-web/scripts/runE2e.ts",
    "packages/app-web/scripts/deployAppWeb.test.ts",
    "packages/metrics/scripts/collectLines.ts",
    "packages/app-electrobun/scripts/releaseMacos.sh",
  ]) {
    expect(ciScopes([path]).terraform, path).toBe(false);
  }
});

test("every non-terraform file read by checkInfrastructureParity.sh triggers terraform", async () => {
  const parityScript = await Bun.file(
    `${repoRoot}/scripts/checks/checkInfrastructureParity.sh`,
  ).text();
  const repoRelativeRefs = new Set<string>();
  for (const match of parityScript.matchAll(
    /(?:\$REPO_ROOT|\$\{REPO_ROOT\})\/((?:scripts|packages)\/[A-Za-z0-9._/$-]+)/g,
  )) {
    const raw = match[1];
    if (!raw) continue;
    if (raw.includes("$variant")) {
      for (const variant of ["app", "demo"]) {
        repoRelativeRefs.add(raw.replaceAll("$variant", variant));
      }
    } else {
      repoRelativeRefs.add(raw);
    }
  }
  expect(repoRelativeRefs.size).toBeGreaterThanOrEqual(8);
  for (const path of repoRelativeRefs) {
    expect(await Bun.file(`${repoRoot}/${path}`).exists(), path).toBe(true);
    expect(ciScopes([path]).terraform, path).toBe(true);
  }
});
