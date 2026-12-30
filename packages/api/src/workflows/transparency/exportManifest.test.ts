import { describe, expect, test } from "bun:test";
import { serializeKeyingCanonicalJson } from "@tearleads/crypto";
import {
  deriveTransparencyTrustManifestFromEnv,
  verifyClientManifestMatchesApiEnv,
} from "./exportManifest";
import type {
  TransparencyManifestGenesisAnchor,
  TransparencyManifestTier,
  TransparencyTrustManifest,
} from "./exportManifestSchema";
import { createTestWitnessTarget } from "./sequencerWitness.testFixtures";
import { RFC6962_EMPTY_TREE_HASH } from "./tileEngine";

const SIGNING_ENV_KEY = "TRANSPARENCY_LOG_SIGNING_CONFIG_JSON";
const WITNESS_ENV_KEY = "TRANSPARENCY_WITNESS_CONFIG_JSON";

function buildSigningEntry(
  logId: string,
  mlDsaFillByte: number,
  c2spFillByte?: number,
) {
  return {
    ...(c2spFillByte === undefined
      ? {}
      : {
          c2spEd25519SeedBase64: Buffer.alloc(32, c2spFillByte).toString(
            "base64",
          ),
        }),
    logId,
    mlDsa87SeedBase64: Buffer.alloc(32, mlDsaFillByte).toString("base64"),
  };
}

function createTierEnv(
  tier: TransparencyManifestTier,
  options?: {
    readonly extraShardLogId?: string;
    readonly requiredWitnessesOverride?: number;
    readonly reverseWitnesses?: boolean;
  },
): NodeJS.ProcessEnv {
  const logId = `transparency.tearleads.com/v1/${tier}`;
  const isProd = tier === "prod";
  const rawWitnesses = isProd
    ? [0xa1, 0xa2, 0xa3, 0xa4].map((b, i) =>
        createTestWitnessTarget(`w${i + 1}.prod.example/v1`, b),
      )
    : [createTestWitnessTarget(`w1.${tier}.example/v1`, 0xb1)];
  const ordered = options?.reverseWitnesses
    ? [...rawWitnesses].reverse()
    : rawWitnesses;
  const signingEntries = [buildSigningEntry(logId, 0x11, 0x22)];
  const witnessEntries = [
    {
      logId,
      maxColludingFaults: isProd ? 1 : 0,
      requiredWitnesses: options?.requiredWitnessesOverride ?? (isProd ? 3 : 1),
      witnesses: ordered.map((w) => ({
        submissionUrl: `https://${w.target.witnessId}`,
        vkey: w.vkey,
      })),
    },
  ];
  if (options?.extraShardLogId) {
    const sw = createTestWitnessTarget("shard-w.example/v1", 0xd1);
    signingEntries.push(buildSigningEntry(options.extraShardLogId, 0x44, 0x33));
    witnessEntries.push({
      logId: options.extraShardLogId,
      maxColludingFaults: 0,
      requiredWitnesses: 1,
      witnesses: [
        { submissionUrl: `https://${sw.target.witnessId}`, vkey: sw.vkey },
      ],
    });
  }
  return {
    TRANSPARENCY_ACTIVE_LOG_ID: logId,
    [SIGNING_ENV_KEY]: JSON.stringify(signingEntries),
    [WITNESS_ENV_KEY]: JSON.stringify(witnessEntries),
  };
}

function flipFirstBase64Byte(encoded: string): string {
  const bytes = Uint8Array.from(Buffer.from(encoded, "base64"));
  bytes[0] = (bytes[0] ?? 0) ^ 0xff;
  return Buffer.from(bytes).toString("base64");
}

function canonicalManifestJson(manifest: TransparencyTrustManifest): string {
  return serializeKeyingCanonicalJson(
    manifest as unknown as Parameters<typeof serializeKeyingCanonicalJson>[0],
  );
}

describe("transparency trust manifest derivation and verification", () => {
  test("derives canonical Rust-validated manifests for local, staging, and prod deterministically", () => {
    for (const tier of ["local", "staging", "prod"] as const) {
      const envForward = createTierEnv(tier);
      const envReversed = createTierEnv(tier, { reverseWitnesses: true });
      const derived = deriveTransparencyTrustManifestFromEnv(envForward, {
        tier,
      });
      const derivedReversed = deriveTransparencyTrustManifestFromEnv(
        envReversed,
        { tier },
      );

      expect(derived.manifestJson).toBe(derivedReversed.manifestJson);
      expect(derived.tier).toBe(tier);
      expect(derived.logId).toBe(`transparency.tearleads.com/v1/${tier}`);
      expect(derived.logKeyFingerprint).toMatch(/^[0-9a-f]{64}$/u);
      expect(derived.c2spLogVkey).toContain(`${derived.logId}+`);
      expect(derived.manifest.globalLog.genesisAnchor).toEqual({
        logRoot: RFC6962_EMPTY_TREE_HASH,
        sourceCheckpoint: null,
        treeSize: 0,
      });

      // Secret seeds must never appear in derived manifest JSON.
      const mlSeedB64 = Buffer.alloc(32, 0x11).toString("base64");
      const c2spSeedB64 = Buffer.alloc(32, 0x22).toString("base64");
      expect(derived.manifestJson).not.toContain(mlSeedB64);
      expect(derived.manifestJson).not.toContain(c2spSeedB64);

      const verified = verifyClientManifestMatchesApiEnv(
        derived.manifestJson,
        envReversed,
        { tier },
      );
      expect(verified.logId).toBe(derived.logId);
      expect(verified.logKeyFingerprint).toBe(derived.logKeyFingerprint);
      expect(verified.orgShardCount).toBe(0);
    }
  });

  test("supports cutover/DR non-empty genesisAnchor with sourceCheckpoint", () => {
    const env = createTierEnv("prod");
    const genesisAnchor: TransparencyManifestGenesisAnchor = {
      logRoot: "a".repeat(64),
      sourceCheckpoint: {
        breakGlassDr: true,
        logId: "transparency.tearleads.com/v1/prod/epoch-0",
        logRoot: "b".repeat(64),
        treeSize: 42,
      },
      treeSize: 17,
    };
    const derived = deriveTransparencyTrustManifestFromEnv(env, {
      genesisAnchor,
      tier: "prod",
    });
    expect(derived.manifest.globalLog.genesisAnchor).toEqual(genesisAnchor);

    const verified = verifyClientManifestMatchesApiEnv(
      derived.manifestJson,
      env,
      { genesisAnchor, tier: "prod" },
    );
    expect(verified.logId).toBe("transparency.tearleads.com/v1/prod");

    // Verifying against default greenfield fails closed when client pins cutover genesis.
    expect(() =>
      verifyClientManifestMatchesApiEnv(derived.manifestJson, env, {
        tier: "prod",
      }),
    ).toThrow("genesisAnchor");
  });

  test("refuses prod f=0, tier mismatch, missing active log, and missing C2SP seed", () => {
    const w1 = createTestWitnessTarget("w1.bad.example/v1", 0xc1);
    const prodLogId = "transparency.tearleads.com/v1/prod";
    const stagingEnv = createTierEnv("staging");
    const badDeriveCases: readonly [
      NodeJS.ProcessEnv,
      TransparencyManifestTier,
      string,
    ][] = [
      [
        {
          TRANSPARENCY_ACTIVE_LOG_ID: prodLogId,
          [SIGNING_ENV_KEY]: JSON.stringify([
            buildSigningEntry(prodLogId, 0x11, 0x22),
          ]),
          [WITNESS_ENV_KEY]: JSON.stringify([
            {
              logId: prodLogId,
              maxColludingFaults: 0,
              requiredWitnesses: 1,
              witnesses: [
                { submissionUrl: "https://w1.bad.example/v1", vkey: w1.vkey },
              ],
            },
          ]),
        },
        "prod",
        "f = 1",
      ],
      [stagingEnv, "prod", "tier"],
      [
        {
          [SIGNING_ENV_KEY]: stagingEnv[SIGNING_ENV_KEY],
          [WITNESS_ENV_KEY]: stagingEnv[WITNESS_ENV_KEY],
        },
        "staging",
        "TRANSPARENCY_ACTIVE_LOG_ID",
      ],
      [
        {
          TRANSPARENCY_ACTIVE_LOG_ID: "transparency.tearleads.com/v1/staging",
          [SIGNING_ENV_KEY]: JSON.stringify([
            buildSigningEntry("transparency.tearleads.com/v1/staging", 0x11),
          ]),
          [WITNESS_ENV_KEY]: stagingEnv[WITNESS_ENV_KEY],
        },
        "staging",
        "c2spEd25519SeedBase64",
      ],
    ];
    for (const [env, tier, expectedError] of badDeriveCases) {
      expect(() =>
        deriveTransparencyTrustManifestFromEnv(env, { tier }),
      ).toThrow(expectedError);
    }
  });

  test("verifyClientManifestMatchesApiEnv accepts reordered witnesses and valid org shards, and fails closed on every drift vector", () => {
    const shardLogId = "transparency.tearleads.com/v1/prod/shards/org-alpha";
    const envPlainProd = createTierEnv("prod");
    const envWithShard = createTierEnv("prod", { extraShardLogId: shardLogId });
    const derivedGlobal = deriveTransparencyTrustManifestFromEnv(envPlainProd, {
      tier: "prod",
    });
    // Deriving without pinning an API-configured tier shard fails closed.
    expect(() =>
      deriveTransparencyTrustManifestFromEnv(envWithShard, { tier: "prod" }),
    ).toThrow("not pinned in orgShards");
    // Verifying a manifest that omits an API-configured tier shard fails closed.
    expect(() =>
      verifyClientManifestMatchesApiEnv(
        derivedGlobal.manifestJson,
        envWithShard,
        { tier: "prod" },
      ),
    ).toThrow("not pinned in orgShards");

    const derivedWithShard = deriveTransparencyTrustManifestFromEnv(
      envWithShard,
      {
        orgShards: { "org-alpha": { logId: shardLogId } },
        tier: "prod",
      },
    );
    const derivedShard = derivedWithShard.manifest.orgShards["org-alpha"];
    expect(derivedShard).toBeDefined();
    if (!derivedShard) {
      throw new Error("expected derived org-alpha shard");
    }
    const manifestWithShard: TransparencyTrustManifest = {
      ...derivedWithShard.manifest,
      globalLog: {
        ...derivedWithShard.manifest.globalLog,
        witnesses: [...derivedWithShard.manifest.globalLog.witnesses].reverse(),
      },
    };
    const verifiedWithShard = verifyClientManifestMatchesApiEnv(
      canonicalManifestJson(manifestWithShard),
      envWithShard,
      { tier: "prod" },
    );
    expect(verifiedWithShard.orgShardCount).toBe(1);

    // Non-greenfield orgShardGenesisAnchors matching path succeeds; signing-only shard fails closed.
    const shardCutoverAnchor: TransparencyManifestGenesisAnchor = {
      logRoot: "e".repeat(64),
      sourceCheckpoint: {
        breakGlassDr: false,
        logId: "transparency.tearleads.com/v1/prod",
        logRoot: "f".repeat(64),
        treeSize: 12,
      },
      treeSize: 12,
    };
    const derivedCutoverShard = deriveTransparencyTrustManifestFromEnv(
      envWithShard,
      {
        orgShards: {
          "org-alpha": { genesisAnchor: shardCutoverAnchor, logId: shardLogId },
        },
        tier: "prod",
      },
    );
    expect(
      verifyClientManifestMatchesApiEnv(
        derivedCutoverShard.manifestJson,
        envWithShard,
        {
          orgShardGenesisAnchors: { "org-alpha": shardCutoverAnchor },
          tier: "prod",
        },
      ).orgShardCount,
    ).toBe(1);

    const baseSigningEntries = JSON.parse(
      envPlainProd[SIGNING_ENV_KEY] ?? "[]",
    ) as unknown[];
    expect(() =>
      deriveTransparencyTrustManifestFromEnv(
        {
          ...envPlainProd,
          [SIGNING_ENV_KEY]: JSON.stringify([
            ...baseSigningEntries,
            buildSigningEntry(
              "transparency.tearleads.com/v1/prod/shards/org-signing-only",
              0x66,
              0x55,
            ),
          ]),
        },
        { tier: "prod" },
      ),
    ).toThrow("not pinned in orgShards");

    // Explicit maxColludingFaults drift test (M=4, N=4, f=1 vs client f=2).
    const envStrictQuorum = createTierEnv("prod", {
      requiredWitnessesOverride: 4,
    });
    const strictDerived = deriveTransparencyTrustManifestFromEnv(
      envStrictQuorum,
      { tier: "prod" },
    );
    expect(() =>
      verifyClientManifestMatchesApiEnv(
        canonicalManifestJson({
          ...strictDerived.manifest,
          globalLog: {
            ...strictDerived.manifest.globalLog,
            maxColludingFaults: 2,
          },
        }),
        envStrictQuorum,
        { tier: "prod" },
      ),
    ).toThrow("globalLog.maxColludingFaults mismatch");

    const base = derivedGlobal.manifest;
    const altWitness = createTestWitnessTarget("w5.alt.example/v1", 0xe5);
    const altKeyB64 = Buffer.from(altWitness.target.ed25519PublicKey).toString(
      "base64",
    );
    const withGlobalLog = (
      patch: Partial<TransparencyTrustManifest["globalLog"]>,
    ): string =>
      canonicalManifestJson({
        ...base,
        globalLog: { ...base.globalLog, ...patch },
      });
    const driftCases: readonly [string, string, string, NodeJS.ProcessEnv][] = [
      ["blank manifest", "   ", "empty or unset", envPlainProd],
      [
        "duplicate JSON key smuggling",
        derivedGlobal.manifestJson.replace(
          '"version":1',
          '"version":1,"version":1',
        ),
        "core validation",
        envPlainProd,
      ],
      [
        "unknown top-level key",
        `${derivedGlobal.manifestJson.slice(0, -1)},"extra":1}`,
        "core validation",
        envPlainProd,
      ],
      [
        "drifted globalLog.logId",
        withGlobalLog({ logId: "transparency.tearleads.com/v1/prod/other" }),
        "globalLog.logId mismatch",
        envPlainProd,
      ],
      [
        "tampered ML-DSA-87 public key",
        withGlobalLog({
          logMlDsa87PublicKey: flipFirstBase64Byte(
            base.globalLog.logMlDsa87PublicKey,
          ),
        }),
        "globalLog.logMlDsa87PublicKey",
        envPlainProd,
      ],
      [
        "tampered C2SP Ed25519 public key",
        withGlobalLog({ c2spEd25519PublicKey: altKeyB64 }),
        "globalLog.c2spEd25519PublicKey",
        envPlainProd,
      ],
      [
        "drifted requiredWitnesses",
        withGlobalLog({ requiredWitnesses: 4 }),
        "globalLog.requiredWitnesses mismatch",
        envPlainProd,
      ],
      [
        "missing witness in client manifest (3-of-3 vs 3-of-4)",
        withGlobalLog({ witnesses: base.globalLog.witnesses.slice(0, 3) }),
        "globalLog.witnesses count mismatch",
        envPlainProd,
      ],
      [
        "substituted witnessId in client manifest",
        withGlobalLog({
          witnesses: [
            ...base.globalLog.witnesses.slice(0, 3),
            {
              algorithm: "ed25519-cosignature-v1",
              publicKey: altKeyB64,
              witnessId: altWitness.target.witnessId,
            },
          ],
        }),
        "missing API-configured witness",
        envPlainProd,
      ],
      [
        "swapped witness public key",
        withGlobalLog({
          witnesses: base.globalLog.witnesses.map((item, idx) =>
            idx === 0 ? { ...item, publicKey: altKeyB64 } : item,
          ),
        }),
        "does not match API witness public key",
        envPlainProd,
      ],
      [
        "tampered orgShard ML-DSA-87 public key",
        canonicalManifestJson({
          ...manifestWithShard,
          orgShards: {
            "org-alpha": {
              ...derivedShard,
              logMlDsa87PublicKey: flipFirstBase64Byte(
                derivedShard.logMlDsa87PublicKey,
              ),
            },
          },
        }),
        "orgShards.org-alpha.logMlDsa87PublicKey",
        envWithShard,
      ],
      [
        "drifted orgShard genesisAnchor",
        canonicalManifestJson({
          ...manifestWithShard,
          orgShards: {
            "org-alpha": {
              ...derivedShard,
              genesisAnchor: {
                logRoot: "c".repeat(64),
                sourceCheckpoint: {
                  breakGlassDr: false,
                  logId: "transparency.tearleads.com/v1/prod",
                  logRoot: "d".repeat(64),
                  treeSize: 9,
                },
                treeSize: 9,
              },
            },
          },
        }),
        "orgShards.org-alpha.genesisAnchor",
        envWithShard,
      ],
      [
        "orgShard missing from API env",
        canonicalManifestJson({
          ...base,
          orgShards: {
            "org-unknown": {
              ...derivedShard,
              logId: "transparency.tearleads.com/v1/prod/shards/org-unknown",
            },
          },
        }),
        "orgShards.org-unknown",
        envWithShard,
      ],
    ];

    for (const [name, mutated, expectedError, targetEnv] of driftCases) {
      expect(
        () =>
          verifyClientManifestMatchesApiEnv(mutated, targetEnv, {
            tier: "prod",
          }),
        name,
      ).toThrow(expectedError);
    }
  });
});
