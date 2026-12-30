import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  normalizeReleaseManifestTier,
  validateTransparencyManifestJson,
} from "./validateTransparencyManifestEnv";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const BASE_LOG_JSON =
  '{"logId":"transparency.tearleads.com/v1/prod","logMlDsa87PublicKey":"AAAA","c2spEd25519PublicKey":null,"genesisAnchor":{"treeSize":0,"logRoot":"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855","sourceCheckpoint":null},"witnesses":[{"witnessId":"witness.tearleads.com/v1/primary","algorithm":"ed25519-cosignature-v1","publicKey":"BBBB"}],"requiredWitnesses":1,"maxColludingFaults":0}';

function makeLog(logId: string, overrides: Record<string, unknown> = {}) {
  return { ...JSON.parse(BASE_LOG_JSON), logId, ...overrides };
}

function makeManifest(
  tier: "staging" | "prod",
  overrides: Record<string, unknown> = {},
): string {
  return JSON.stringify({
    version: 1,
    tier,
    globalLog: makeLog(`transparency.tearleads.com/v1/${tier}`),
    orgShards: {},
    ...overrides,
  });
}

const STAGING_MANIFEST = makeManifest("staging");
const PROD_MANIFEST = makeManifest("prod");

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
    const shardAnchor = JSON.parse(
      `{"treeSize":4,"logRoot":"${"a".repeat(64)}","sourceCheckpoint":{"logId":"transparency.tearleads.com/v1/prod","treeSize":10,"logRoot":"${"b".repeat(64)}","breakGlassDr":false}}`,
    );
    expect(
      validateTransparencyManifestJson(
        makeManifest("prod", {
          orgShards: {
            "org-1": makeLog("transparency.tearleads.com/v1/org/org-1", {
              genesisAnchor: shardAnchor,
            }),
          },
        }),
        "prod",
      ),
    ).toBeNull();
  });

  test("rejects malformed JSON, cross-tier, truncated shapes, unknown keys, and invalid quorums", () => {
    const cases: readonly [string, "prod" | "staging", string][] = [
      ["{tier:prod}", "prod", "valid JSON"],
      ["[]", "prod", "JSON object"],
      [makeManifest("prod", { version: 2 }), "prod", "version 1"],
      [STAGING_MANIFEST, "prod", 'tier must be "prod"'],
      [PROD_MANIFEST, "staging", 'tier must be "staging"'],
      [
        '{"version":1,"tier":"prod","globalLog":{"logId":"x"}}',
        "prod",
        "exact keys",
      ],
      [makeManifest("prod", { extraField: true }), "prod", "exact keys"],
      [
        makeManifest("prod", {
          globalLog: makeLog("transparency.tearleads.com/v1/prod", {
            unknownKey: 1,
          }),
        }),
        "prod",
        "exact keys",
      ],
      [
        makeManifest("prod", {
          globalLog: makeLog("transparency.tearleads.com/v1/prod", {
            witnesses: [],
          }),
        }),
        "prod",
        "witnesses",
      ],
      [
        makeManifest("prod", {
          globalLog: makeLog("transparency.tearleads.com/v1/prod", {
            maxColludingFaults: 1,
          }),
        }),
        "prod",
        "quorum intersection",
      ],
    ];
    for (const [raw, tier, expected] of cases) {
      expect(validateTransparencyManifestJson(raw, tier)).toContain(expected);
    }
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
