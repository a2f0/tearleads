import { beforeAll, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { loadLocalWasmTransport } from "../src/bunLoader";
import { createPqcClient, type PqcServiceClient } from "../src/index";
import {
  MAX_RELEASE_MANIFEST_BYTES,
  normalizeReleaseManifestTier,
  validateTransparencyManifestJson,
} from "./validateTransparencyManifestEnv";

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

    // Oversized manifests fail closed before mobile 64 KiB profile budgets overflow.
    const oversized = `{"pad":"${"x".repeat(MAX_RELEASE_MANIFEST_BYTES)}"}`;
    expect(await validateTransparencyManifestJson(oversized, "prod")).toContain(
      `${MAX_RELEASE_MANIFEST_BYTES}-byte release manifest limit`,
    );
  });
});
