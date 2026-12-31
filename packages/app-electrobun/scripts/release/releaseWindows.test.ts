import { expect, test } from "bun:test";
import { runWindowsRelease } from "./releaseWindows.testUtils";

for (const tier of ["staging", "production"]) {
  test(`the ${tier} operator command uploads maps before all R2 publication`, async () => {
    const result = await runWindowsRelease("upload", tier);
    expect(result.code, result.output).toBe(0);
    const sentry = result.calls.indexOf(`sentry ${tier} win-x64`);
    const aws = result.calls.findIndex((call) => call.startsWith("aws "));
    expect(sentry).toBeGreaterThan(0);
    expect(aws).toBeGreaterThan(sentry);
    expect(result.calls.filter((call) => call.startsWith("aws "))).toHaveLength(
      5,
    );
    expect(result.calls.at(-1)).toContain(
      `${tier === "staging" ? "canary" : "stable"}-win-x64-download.json`,
    );
  });
}

for (const failure of [
  "failed-run",
  "wrong-event",
  "wrong-workflow",
  "wrong-commit",
  "missing-artifact",
  "wrong-tier",
  "corrupt-artifact",
  "missing-maps",
  "sentry",
]) {
  test(`the operator command refuses ${failure} before any R2 write`, async () => {
    const result = await runWindowsRelease("upload", "staging", failure);
    expect(result.code, result.output).not.toBe(0);
    expect(result.calls.filter((call) => call.startsWith("aws "))).toEqual([]);
    if (failure !== "sentry")
      expect(result.calls.filter((call) => call.startsWith("sentry "))).toEqual(
        [],
      );
  });
}

test("download retrieves packages without any Sentry or AWS call", async () => {
  const result = await runWindowsRelease("download", "production");
  expect(result.code, result.output).toBe(0);
  expect(result.calls.every((call) => call.startsWith("gh "))).toBe(true);
});

test("build dispatches a verified pushed branch and refuses an unpushed commit", async () => {
  const built = await runWindowsRelease("build", "staging");
  expect(built.code, built.output).toBe(0);
  expect(built.calls.at(-1)).toContain("--ref release/fixture");
  const unpushed = await runWindowsRelease("build", "staging", "unpushed");
  expect(unpushed.code, unpushed.output).not.toBe(0);
  expect(unpushed.calls.some((call) => call.startsWith("gh workflow"))).toBe(
    false,
  );
});

test("Windows workflow passes separate tier manifest vars and buildWindowsNative.sh never falls back to staging in production", async () => {
  const workflowPath = new URL(
    "../../../../.github/workflows/electrobun-windows.yml",
    import.meta.url,
  );
  const workflow = await Bun.file(workflowPath).text();
  expect(workflow).toMatch(
    /TRANSPARENCY_TRUST_MANIFEST_STAGING_JSON:\s*\$\{\{\s*vars\.TRANSPARENCY_TRUST_MANIFEST_STAGING_JSON\s*\}\}/,
  );
  expect(workflow).toMatch(
    /TRANSPARENCY_TRUST_MANIFEST_PRODUCTION_JSON:\s*\$\{\{\s*vars\.TRANSPARENCY_TRUST_MANIFEST_PRODUCTION_JSON\s*\}\}/,
  );
  expect(workflow).not.toContain(
    "vars.TRANSPARENCY_TRUST_MANIFEST_PRODUCTION_JSON || vars.TRANSPARENCY_TRUST_MANIFEST_STAGING_JSON",
  );

  const buildScript = await Bun.file(
    new URL("../buildWindowsNative.sh", import.meta.url),
  ).text();
  const tierCaseMatch = buildScript.match(/case "\$1" in[\s\S]*?esac/);
  expect(tierCaseMatch).not.toBeNull();
  const probe = `set -euo pipefail\n${tierCaseMatch?.[0] ?? ""}\nprintf '%s' "\${BUN_PUBLIC_TRANSPARENCY_TRUST_MANIFEST_JSON:-}"`;

  const runTier = (tier: string, env: Record<string, string>) => {
    const res = Bun.spawnSync(["bash", "-c", probe, "probe", tier], { env });
    expect(res.exitCode, res.stderr.toString()).toBe(0);
    return res.stdout.toString();
  };
  const staging = '{"tier":"staging"}';
  const prod = '{"tier":"prod"}';
  expect(
    runTier("production", {
      BUN_PUBLIC_TRANSPARENCY_TRUST_MANIFEST_JSON: staging,
      TRANSPARENCY_TRUST_MANIFEST_STAGING_JSON: staging,
    }),
  ).toBe("");
  expect(
    runTier("production", {
      TRANSPARENCY_TRUST_MANIFEST_PRODUCTION_JSON: prod,
      TRANSPARENCY_TRUST_MANIFEST_STAGING_JSON: staging,
    }),
  ).toBe(prod);
  expect(
    runTier("staging", { TRANSPARENCY_TRUST_MANIFEST_PRODUCTION_JSON: prod }),
  ).toBe("");
  expect(
    runTier("staging", {
      TRANSPARENCY_TRUST_MANIFEST_PRODUCTION_JSON: prod,
      TRANSPARENCY_TRUST_MANIFEST_STAGING_JSON: staging,
    }),
  ).toBe(staging);
});
