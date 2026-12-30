import { describe, expect, test } from "bun:test";
import { serializeKeyingCanonicalJson } from "@tearleads/crypto";
import {
  deriveTransparencyTrustManifestFromEnv,
  type TransparencyManifestGenesisAnchor,
  type TransparencyManifestTier,
  type TransparencyTrustManifest,
  verifyClientManifestMatchesApiEnv,
} from "./exportManifest";
import { createTestWitnessTarget } from "./sequencerWitness.testFixtures";
import { RFC6962_EMPTY_TREE_HASH } from "./tileEngine";

function buildSigningEntry(input: {
  readonly c2spFillByte?: number | undefined;
  readonly logId: string;
  readonly mlDsaFillByte: number;
}): {
  readonly c2spEd25519SeedBase64?: string;
  readonly logId: string;
  readonly mlDsa87SeedBase64: string;
} {
  return {
    ...(input.c2spFillByte === undefined
      ? {}
      : {
          c2spEd25519SeedBase64: Buffer.alloc(32, input.c2spFillByte).toString(
            "base64",
          ),
        }),
    logId: input.logId,
    mlDsa87SeedBase64: Buffer.alloc(32, input.mlDsaFillByte).toString("base64"),
  };
}

function createTierEnv(
  tier: TransparencyManifestTier,
  options?: {
    readonly extraShards?: readonly {
      readonly c2spFillByte: number;
      readonly logId: string;
      readonly mlDsaFillByte: number;
      readonly witnessByte: number;
    }[];
    readonly requiredWitnessesOverride?: number;
    readonly reverseWitnesses?: boolean;
  },
): NodeJS.ProcessEnv {
  const logId = `transparency.tearleads.com/v1/${tier}`;
  const isProd = tier === "prod";
  const rawWitnesses = isProd
    ? [
        createTestWitnessTarget("w1.prod.example/v1", 0xa1),
        createTestWitnessTarget("w2.prod.example/v1", 0xa2),
        createTestWitnessTarget("w3.prod.example/v1", 0xa3),
        createTestWitnessTarget("w4.prod.example/v1", 0xa4),
      ]
    : [createTestWitnessTarget(`w1.${tier}.example/v1`, 0xb1)];
  const orderedWitnesses = options?.reverseWitnesses
    ? [...rawWitnesses].reverse()
    : rawWitnesses;

  const signingEntries = [
    buildSigningEntry({ c2spFillByte: 0x22, logId, mlDsaFillByte: 0x11 }),
  ];
  const witnessEntries = [
    {
      logId,
      maxColludingFaults: isProd ? 1 : 0,
      requiredWitnesses: options?.requiredWitnessesOverride ?? (isProd ? 3 : 1),
      witnesses: orderedWitnesses.map((item) => ({
        submissionUrl: `https://${item.target.witnessId}`,
        vkey: item.vkey,
      })),
    },
  ];

  for (const shard of options?.extraShards ?? []) {
    const shardWitness = createTestWitnessTarget(
      `shard-w.${shard.witnessByte}.example/v1`,
      shard.witnessByte,
    );
    signingEntries.push(
      buildSigningEntry({
        c2spFillByte: shard.c2spFillByte,
        logId: shard.logId,
        mlDsaFillByte: shard.mlDsaFillByte,
      }),
    );
    witnessEntries.push({
      logId: shard.logId,
      maxColludingFaults: 0,
      requiredWitnesses: 1,
      witnesses: [
        {
          submissionUrl: `https://${shardWitness.target.witnessId}`,
          vkey: shardWitness.vkey,
        },
      ],
    });
  }

  return {
    TRANSPARENCY_ACTIVE_LOG_ID: logId,
    TRANSPARENCY_LOG_SIGNING_CONFIG_JSON: JSON.stringify(signingEntries),
    TRANSPARENCY_WITNESS_CONFIG_JSON: JSON.stringify(witnessEntries),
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
    const weakProdEnv: NodeJS.ProcessEnv = {
      TRANSPARENCY_ACTIVE_LOG_ID: "transparency.tearleads.com/v1/prod",
      TRANSPARENCY_LOG_SIGNING_CONFIG_JSON: JSON.stringify([
        buildSigningEntry({
          c2spFillByte: 0x22,
          logId: "transparency.tearleads.com/v1/prod",
          mlDsaFillByte: 0x11,
        }),
      ]),
      TRANSPARENCY_WITNESS_CONFIG_JSON: JSON.stringify([
        {
          logId: "transparency.tearleads.com/v1/prod",
          maxColludingFaults: 0,
          requiredWitnesses: 1,
          witnesses: [
            { submissionUrl: "https://w1.bad.example/v1", vkey: w1.vkey },
          ],
        },
      ]),
    };
    expect(() =>
      deriveTransparencyTrustManifestFromEnv(weakProdEnv, { tier: "prod" }),
    ).toThrow("f = 1");

    const stagingEnv = createTierEnv("staging");
    expect(() =>
      deriveTransparencyTrustManifestFromEnv(stagingEnv, { tier: "prod" }),
    ).toThrow("tier");

    const signingEnvKey = "TRANSPARENCY_LOG_SIGNING_CONFIG_JSON";
    const witnessEnvKey = "TRANSPARENCY_WITNESS_CONFIG_JSON";
    expect(() =>
      deriveTransparencyTrustManifestFromEnv(
        {
          [signingEnvKey]: stagingEnv[signingEnvKey],
          [witnessEnvKey]: stagingEnv[witnessEnvKey],
        },
        { tier: "staging" },
      ),
    ).toThrow("TRANSPARENCY_ACTIVE_LOG_ID");

    expect(() =>
      deriveTransparencyTrustManifestFromEnv(
        {
          TRANSPARENCY_ACTIVE_LOG_ID: "transparency.tearleads.com/v1/staging",
          [signingEnvKey]: JSON.stringify([
            buildSigningEntry({
              logId: "transparency.tearleads.com/v1/staging",
              mlDsaFillByte: 0x11,
            }),
          ]),
          [witnessEnvKey]: stagingEnv[witnessEnvKey],
        },
        { tier: "staging" },
      ),
    ).toThrow("c2spEd25519SeedBase64");
  });

  test("verifyClientManifestMatchesApiEnv accepts reordered witnesses and valid org shards, and fails closed on every drift vector", () => {
    const shardLogId = "transparency.tearleads.com/v1/prod/shards/org-alpha";
    const envPlainProd = createTierEnv("prod");
    const envWithShard = createTierEnv("prod", {
      extraShards: [
        {
          c2spFillByte: 0x33,
          logId: shardLogId,
          mlDsaFillByte: 0x44,
          witnessByte: 0xd1,
        },
      ],
    });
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
