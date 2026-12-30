import { beforeAll, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { loadLocalWasmTransport } from "../src/bunLoader";
import { createPqcClient, type PqcServiceClient } from "../src/index";
import {
  normalizeReleaseManifestTier,
  validateTransparencyManifestJson,
} from "./validateTransparencyManifestEnv";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const EMPTY_TREE_ROOT =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

function ed25519PublicKeyBase64(): string {
  const { publicKey } = generateKeyPairSync("ed25519");
  const der = publicKey.export({ type: "spki", format: "der" });
  return Buffer.from(der.subarray(-32)).toString("base64");
}

function makeWitnesses(count: number) {
  return Array.from({ length: count }, (_, idx) => ({
    witnessId: `w${idx + 1}.tearleads.com/v1`,
    algorithm: "ed25519-cosignature-v1",
    publicKey: ed25519PublicKeyBase64(),
  }));
}

describe("validateTransparencyManifestEnv (Rust core SSOT)", () => {
  let logMlDsa87PublicKey: string;
  let stagingManifest: string;
  let prodManifest: string;

  function makeLog(
    logId: string,
    tier: "staging" | "prod",
    overrides: Record<string, unknown> = {},
  ) {
    const isProd = tier === "prod";
    return {
      logId,
      logMlDsa87PublicKey,
      c2spEd25519PublicKey: null,
      genesisAnchor: {
        treeSize: 0,
        logRoot: EMPTY_TREE_ROOT,
        sourceCheckpoint: null,
      },
      witnesses: makeWitnesses(isProd ? 4 : 1),
      requiredWitnesses: isProd ? 3 : 1,
      maxColludingFaults: isProd ? 1 : 0,
      ...overrides,
    };
  }

  function makeManifest(
    tier: "staging" | "prod",
    overrides: Record<string, unknown> = {},
  ): string {
    return JSON.stringify({
      version: 1,
      tier,
      globalLog: makeLog(`transparency.tearleads.com/v1/${tier}`, tier),
      orgShards: {},
      ...overrides,
    });
  }

  beforeAll(async () => {
    const transport = await loadLocalWasmTransport();
    const pqc: PqcServiceClient = createPqcClient(transport);
    const seed = new Uint8Array(32).fill(0x5a);
    logMlDsa87PublicKey = Buffer.from(
      pqc.mlDsa87Keygen({ seed }).publicKey,
    ).toString("base64");
    stagingManifest = makeManifest("staging");
    prodManifest = makeManifest("prod");
  });

  test("accepts empty/unset and valid Rust-verified staging/prod manifests (with org shards)", async () => {
    expect(normalizeReleaseManifestTier("staging")).toBe("staging");
    expect(normalizeReleaseManifestTier("production")).toBe("prod");
    expect(normalizeReleaseManifestTier("prod")).toBe("prod");

    expect(
      await validateTransparencyManifestJson(undefined, "staging"),
    ).toBeNull();
    expect(await validateTransparencyManifestJson("   ", "prod")).toBeNull();
    expect(
      await validateTransparencyManifestJson(stagingManifest, "staging"),
    ).toBeNull();
    expect(
      await validateTransparencyManifestJson(prodManifest, "prod"),
    ).toBeNull();
    expect(
      await validateTransparencyManifestJson(
        makeManifest("prod", {
          orgShards: {
            "org-1": makeLog(
              "transparency.tearleads.com/v1/prod/shards/org-1",
              "prod",
            ),
          },
        }),
        "prod",
      ),
    ).toBeNull();
  });

  test("refuses every manifest that Rust SyncInit refuses (tier, keys, quorum, shards, roots)", async () => {
    const dupWitness = makeWitnesses(1)[0];
    const cases: readonly [string, "prod" | "staging", string][] = [
      ["{tier:prod}", "prod", "single quotes"],
      ["[]", "prod", "object"],
      [makeManifest("prod", { version: 2 }), "prod", "version"],
      [stagingManifest, "prod", 'tier must be "prod"'],
      [prodManifest, "staging", 'tier must be "staging"'],
      [
        makeManifest("prod", { extraField: true }),
        "prod",
        "exact required keys",
      ],
      [
        makeManifest("prod", {
          globalLog: makeLog("transparency.tearleads.com/v1/prod", "prod", {
            logMlDsa87PublicKey: "AAAA",
          }),
        }),
        "prod",
        "2592 bytes",
      ],
      [
        makeManifest("prod", {
          globalLog: makeLog("transparency.tearleads.com/v1/staging", "prod"),
        }),
        "prod",
        "deployment tier",
      ],
      [
        makeManifest("prod", {
          globalLog: makeLog("transparency.tearleads.com/v1/prod", "staging"),
        }),
        "prod",
        "f = 1",
      ],
      [
        makeManifest("prod", {
          globalLog: makeLog("transparency.tearleads.com/v1/prod", "prod", {
            genesisAnchor: {
              treeSize: 0,
              logRoot: "a".repeat(64),
              sourceCheckpoint: null,
            },
          }),
        }),
        "prod",
        "empty tree hash",
      ],
      [
        makeManifest("prod", {
          orgShards: {
            "org-1": makeLog("transparency.tearleads.com/v1/org/org-1", "prod"),
          },
        }),
        "prod",
        "/shards/",
      ],
      [
        makeManifest("staging", {
          globalLog: makeLog(
            "transparency.tearleads.com/v1/staging",
            "staging",
            {
              witnesses: [
                dupWitness,
                {
                  witnessId: "w2.tearleads.com/v1",
                  algorithm: "ed25519-cosignature-v1",
                  publicKey: dupWitness?.publicKey ?? "",
                },
              ],
              requiredWitnesses: 2,
            },
          ),
        }),
        "staging",
        "reuses a public key",
      ],
      [
        makeManifest("staging", {
          globalLog: makeLog(
            "transparency.tearleads.com/v1/staging",
            "staging",
            {
              witnesses: [
                {
                  witnessId: "w1.tearleads.com/v1",
                  algorithm: "ed25519-cosignature-v1",
                  publicKey: Buffer.alloc(32, 0).toString("base64"),
                },
              ],
            },
          ),
        }),
        "staging",
        "invalid or weak",
      ],
    ];
    for (const [raw, tier, expected] of cases) {
      const problem = await validateTransparencyManifestJson(raw, tier);
      expect(problem, `expected refusal containing "${expected}"`).toContain(
        expected,
      );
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

    expect(
      runTier("production", {
        BUN_PUBLIC_TRANSPARENCY_TRUST_MANIFEST_JSON: stagingManifest,
        TRANSPARENCY_TRUST_MANIFEST_STAGING_JSON: stagingManifest,
      }),
    ).toBe("");
    expect(
      runTier("production", {
        TRANSPARENCY_TRUST_MANIFEST_PRODUCTION_JSON: prodManifest,
        TRANSPARENCY_TRUST_MANIFEST_STAGING_JSON: stagingManifest,
      }),
    ).toBe(prodManifest);
    expect(
      runTier("staging", {
        TRANSPARENCY_TRUST_MANIFEST_PRODUCTION_JSON: prodManifest,
      }),
    ).toBe("");
    expect(
      runTier("staging", {
        TRANSPARENCY_TRUST_MANIFEST_PRODUCTION_JSON: prodManifest,
        TRANSPARENCY_TRUST_MANIFEST_STAGING_JSON: stagingManifest,
      }),
    ).toBe(stagingManifest);
  });
});
