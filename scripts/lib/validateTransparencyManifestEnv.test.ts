import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  normalizeReleaseManifestTier,
  validateTransparencyManifestJson,
} from "./validateTransparencyManifestEnv";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const STAGING_MANIFEST =
  '{"version":1,"tier":"staging","globalLog":{"logId":"transparency.tearleads.com/v1/staging"}}';
const PROD_MANIFEST =
  '{"version":1,"tier":"prod","globalLog":{"logId":"transparency.tearleads.com/v1/prod"}}';

describe("validateTransparencyManifestEnv", () => {
  test("accepts empty/unset and valid tier-matched v1 manifests", () => {
    expect(normalizeReleaseManifestTier("staging")).toBe("staging");
    expect(normalizeReleaseManifestTier("production")).toBe("prod");
    expect(normalizeReleaseManifestTier("prod")).toBe("prod");

    expect(validateTransparencyManifestJson(undefined, "staging")).toBeNull();
    expect(validateTransparencyManifestJson("   ", "prod")).toBeNull();
    expect(
      validateTransparencyManifestJson(STAGING_MANIFEST, "staging"),
    ).toBeNull();
    expect(validateTransparencyManifestJson(PROD_MANIFEST, "prod")).toBeNull();
  });

  test("rejects unquoted/malformed JSON, cross-tier manifests, and missing globalLog.logId", () => {
    expect(validateTransparencyManifestJson("{tier:prod}", "prod")).toContain(
      "valid JSON",
    );
    expect(validateTransparencyManifestJson("[]", "prod")).toContain(
      "JSON object",
    );
    expect(
      validateTransparencyManifestJson(
        '{"version":2,"tier":"prod","globalLog":{"logId":"x"}}',
        "prod",
      ),
    ).toContain("version 1");
    expect(
      validateTransparencyManifestJson(STAGING_MANIFEST, "prod"),
    ).toContain('tier must be "prod"');
    expect(
      validateTransparencyManifestJson(PROD_MANIFEST, "staging"),
    ).toContain('tier must be "staging"');
    expect(
      validateTransparencyManifestJson(
        '{"version":1,"tier":"prod","globalLog":{}}',
        "prod",
      ),
    ).toContain("globalLog.logId");
  });

  test("Windows workflow passes separate tier manifest vars and buildWindowsNative.sh never falls back to staging in production", async () => {
    const workflow = await readFile(
      resolve(REPO_ROOT, ".github/workflows/electrobun-windows.yml"),
      "utf8",
    );
    expect(workflow).toMatch(
      /TRANSPARENCY_TRUST_MANIFEST_STAGING_JSON:\s*\$\{\{\s*vars\.TRANSPARENCY_TRUST_MANIFEST_STAGING_JSON\s*\}\}/,
    );
    expect(workflow).toMatch(
      /TRANSPARENCY_TRUST_MANIFEST_PRODUCTION_JSON:\s*\$\{\{\s*vars\.TRANSPARENCY_TRUST_MANIFEST_PRODUCTION_JSON\s*\}\}/,
    );
    expect(workflow).not.toContain(
      "vars.TRANSPARENCY_TRUST_MANIFEST_PRODUCTION_JSON || vars.TRANSPARENCY_TRUST_MANIFEST_STAGING_JSON",
    );

    const buildScript = await readFile(
      resolve(
        REPO_ROOT,
        "packages/app-electrobun/scripts/buildWindowsNative.sh",
      ),
      "utf8",
    );
    const tierCaseMatch = buildScript.match(/case "\$1" in[\s\S]*?esac/);
    expect(tierCaseMatch).not.toBeNull();
    const probe = `set -euo pipefail\n${tierCaseMatch?.[0] ?? ""}\nprintf '%s' "\${BUN_PUBLIC_TRANSPARENCY_TRUST_MANIFEST_JSON:-}"`;

    const runTier = (tier: string, env: Record<string, string>) => {
      const res = Bun.spawnSync(["bash", "-c", probe, "probe", tier], { env });
      expect(res.exitCode, res.stderr.toString()).toBe(0);
      return res.stdout.toString();
    };

    // Production with staging var populated and production var unset MUST stay empty.
    expect(
      runTier("production", {
        BUN_PUBLIC_TRANSPARENCY_TRUST_MANIFEST_JSON: STAGING_MANIFEST,
        TRANSPARENCY_TRUST_MANIFEST_STAGING_JSON: STAGING_MANIFEST,
      }),
    ).toBe("");
    // Production with production var set selects production manifest only.
    expect(
      runTier("production", {
        TRANSPARENCY_TRUST_MANIFEST_PRODUCTION_JSON: PROD_MANIFEST,
        TRANSPARENCY_TRUST_MANIFEST_STAGING_JSON: STAGING_MANIFEST,
      }),
    ).toBe(PROD_MANIFEST);
    // Staging with only production var set MUST stay empty.
    expect(
      runTier("staging", {
        TRANSPARENCY_TRUST_MANIFEST_PRODUCTION_JSON: PROD_MANIFEST,
      }),
    ).toBe("");
    expect(
      runTier("staging", {
        TRANSPARENCY_TRUST_MANIFEST_PRODUCTION_JSON: PROD_MANIFEST,
        TRANSPARENCY_TRUST_MANIFEST_STAGING_JSON: STAGING_MANIFEST,
      }),
    ).toBe(STAGING_MANIFEST);
  });
});
