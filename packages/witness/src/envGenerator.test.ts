import { describe, expect, test } from "bun:test";
import {
  parseWitnessWorkerConfig,
  validateWitnessAgainstApiTransparencyEnv,
} from "./config";
import {
  formatGeneratedWitnessEnv,
  generateCloudflareWitnessEnv,
  witnessHostnameForTier,
} from "./envGenerator";

function deterministicRng(startByte: number): (length: number) => Uint8Array {
  let current = startByte;
  return (length: number) => {
    const out = new Uint8Array(length).fill(current);
    current += 1;
    return out;
  };
}

describe("generateCloudflareWitnessEnv", () => {
  test("generates staging 1-of-1 and prod 3-of-4 configs with matching vkeys", () => {
    const tiers = [
      {
        expectedHost: "witness-staging.tearleads.com",
        expectedLogId: "transparency.tearleads.com/v1/staging",
        faults: 0,
        required: 1,
        seedByte: 0x10,
        slots: 1,
        tier: "staging" as const,
      },
      {
        expectedHost: "witness.tearleads.com",
        expectedLogId: "transparency.tearleads.com/v1/prod",
        faults: 1,
        required: 3,
        seedByte: 0x20,
        slots: 4,
        tier: "prod" as const,
      },
    ];

    const bundles = tiers.map((spec) => {
      expect(witnessHostnameForTier(spec.tier, "tearleads.com")).toBe(
        spec.expectedHost,
      );
      const bundle = generateCloudflareWitnessEnv({
        domain: "tearleads.com",
        generateLogSeeds: true,
        randomBytesFn: deterministicRng(spec.seedByte),
        tier: spec.tier,
      });
      expect(bundle.slotCount).toBe(spec.slots);
      expect(bundle.requiredWitnesses).toBe(spec.required);
      expect(bundle.maxColludingFaults).toBe(spec.faults);
      expect(bundle.activeLogId).toBe(spec.expectedLogId);
      return bundle;
    });
    const prod = bundles[1];
    if (prod === undefined) {
      throw new Error("Expected prod bundle");
    }

    const apiConfig = JSON.parse(
      prod.transparencyWitnessConfigJson,
    ) as readonly {
      readonly logId: string;
      readonly maxColludingFaults: number;
      readonly requiredWitnesses: number;
      readonly witnesses: readonly {
        readonly submissionUrl: string;
        readonly vkey: string;
      }[];
    }[];
    expect(apiConfig[0]?.witnesses.map((w) => w.submissionUrl)).toEqual([
      "https://witness.tearleads.com/w1",
      "https://witness.tearleads.com/w2",
      "https://witness.tearleads.com/w3",
      "https://witness.tearleads.com/w4",
    ]);

    const rendered = formatGeneratedWitnessEnv(prod, "all");
    expect(rendered).toContain("export WITNESS_SLOTS_JSON=");
    expect(rendered).toContain("export WITNESS_ALLOWED_LOGS_JSON=");
    expect(rendered).toContain("export TRANSPARENCY_WITNESS_CONFIG_JSON=");
    expect(rendered).toContain(prod.c2spLogVkey);
  });

  test("reuses existing TRANSPARENCY_LOG_SIGNING_CONFIG_JSON and supports 4-of-6 prod", () => {
    const existingLogId = "transparency.tearleads.com/v1/prod/r2";
    const env = {
      TRANSPARENCY_ACTIVE_LOG_ID: existingLogId,
      TRANSPARENCY_LOG_SIGNING_CONFIG_JSON: JSON.stringify([
        {
          c2spEd25519SeedBase64: Buffer.alloc(32, 0x71).toString("base64"),
          logId: existingLogId,
          mlDsa87SeedBase64: Buffer.alloc(32, 0x72).toString("base64"),
        },
      ]),
    };

    const bundle = generateCloudflareWitnessEnv(
      {
        domain: "tearleads.com",
        maxColludingFaults: 1,
        randomBytesFn: deterministicRng(0x80),
        requiredWitnesses: 4,
        slotCount: 6,
        tier: "prod",
      },
      env,
    );
    expect(bundle.activeLogId).toBe(existingLogId);
    expect(bundle.transparencyLogSigningConfigJson).toBeUndefined();
    expect(bundle.slotCount).toBe(6);
    expect(bundle.requiredWitnesses).toBe(4);
    const renderedWorker = formatGeneratedWitnessEnv(bundle, "worker-env");
    expect(renderedWorker).toContain(
      `export TRANSPARENCY_ACTIVE_LOG_ID='${existingLogId}'`,
    );
    expect(renderedWorker).not.toContain(
      "TRANSPARENCY_LOG_SIGNING_CONFIG_JSON",
    );
  });

  test("refuses weak quorum and prod f=0", () => {
    expect(() =>
      generateCloudflareWitnessEnv({
        domain: "tearleads.com",
        generateLogSeeds: true,
        maxColludingFaults: 0,
        requiredWitnesses: 1,
        slotCount: 1,
        tier: "prod",
      }),
    ).toThrow("f = 1");

    expect(() =>
      generateCloudflareWitnessEnv({
        domain: "tearleads.com",
        generateLogSeeds: true,
        maxColludingFaults: 1,
        requiredWitnesses: 2,
        slotCount: 3,
        tier: "prod",
      }),
    ).toThrow("2M - N > f");
  });

  test("cross-validates witness config against API transparency env and catches logId/key drift", () => {
    const bundle = generateCloudflareWitnessEnv({
      domain: "tearleads.com",
      generateLogSeeds: true,
      randomBytesFn: deterministicRng(0x30),
      tier: "prod",
    });
    const config = parseWitnessWorkerConfig({
      WITNESS_ALLOWED_LOGS_JSON: bundle.witnessAllowedLogsJson,
      WITNESS_SLOTS_JSON: bundle.witnessSlotsJson,
    });

    expect(() =>
      validateWitnessAgainstApiTransparencyEnv(config, {
        TRANSPARENCY_ACTIVE_LOG_ID: bundle.activeLogId,
        TRANSPARENCY_LOG_SIGNING_CONFIG_JSON:
          bundle.transparencyLogSigningConfigJson,
        TRANSPARENCY_WITNESS_CONFIG_JSON: bundle.transparencyWitnessConfigJson,
      }),
    ).not.toThrow();

    expect(() =>
      validateWitnessAgainstApiTransparencyEnv(config, {
        TRANSPARENCY_ACTIVE_LOG_ID: "transparency.tearleads.com/v1/prod/r9",
      }),
    ).toThrow("WITNESS_ALLOWED_LOGS_JSON is missing active");

    const otherBundle = generateCloudflareWitnessEnv({
      domain: "tearleads.com",
      generateLogSeeds: true,
      randomBytesFn: deterministicRng(0x90),
      tier: "prod",
    });
    expect(() =>
      validateWitnessAgainstApiTransparencyEnv(config, {
        TRANSPARENCY_ACTIVE_LOG_ID: bundle.activeLogId,
        TRANSPARENCY_LOG_SIGNING_CONFIG_JSON:
          otherBundle.transparencyLogSigningConfigJson,
      }),
    ).toThrow("does not match TRANSPARENCY_LOG_SIGNING_CONFIG_JSON");

    expect(() =>
      validateWitnessAgainstApiTransparencyEnv(config, {
        TRANSPARENCY_ACTIVE_LOG_ID: bundle.activeLogId,
        TRANSPARENCY_WITNESS_CONFIG_JSON:
          otherBundle.transparencyWitnessConfigJson,
      }),
    ).toThrow("does not match WITNESS_SLOTS_JSON");

    expect(() =>
      validateWitnessAgainstApiTransparencyEnv(config, {
        TRANSPARENCY_ACTIVE_LOG_ID: bundle.activeLogId,
        TRANSPARENCY_WITNESS_CONFIG_JSON: JSON.stringify([
          {
            logId: bundle.activeLogId,
            maxColludingFaults: 1,
            requiredWitnesses: 3,
            witnesses: [
              {
                ed25519PublicKeyBase64: Buffer.alloc(32, 0xaa).toString(
                  "base64",
                ),
                submissionUrl: "https://witness.tearleads.com/w1",
                witnessId: "witness.tearleads.com/w1",
              },
            ],
          },
        ]),
      }),
    ).toThrow("does not match WITNESS_SLOTS_JSON");

    // Unmatched target on the self-hosted witness host fails closed; an
    // independent external witness host is allowed alongside local slots.
    expect(() =>
      validateWitnessAgainstApiTransparencyEnv(config, {
        TRANSPARENCY_ACTIVE_LOG_ID: bundle.activeLogId,
        TRANSPARENCY_WITNESS_CONFIG_JSON: JSON.stringify([
          {
            logId: bundle.activeLogId,
            maxColludingFaults: 1,
            requiredWitnesses: 3,
            witnesses: [
              {
                ed25519PublicKeyBase64: Buffer.alloc(32, 0xab).toString(
                  "base64",
                ),
                submissionUrl: "https://witness.tearleads.com/w9",
                witnessId: "witness.tearleads.com/w9",
              },
            ],
          },
        ]),
      }),
    ).toThrow("missing from WITNESS_SLOTS_JSON");

    // Matching vkey/witnessId paired with a swapped slot submissionUrl fails.
    const parsedProdApi = JSON.parse(
      bundle.transparencyWitnessConfigJson,
    ) as readonly {
      readonly logId: string;
      readonly maxColludingFaults: number;
      readonly requiredWitnesses: number;
      readonly witnesses: readonly {
        readonly submissionUrl: string;
        readonly vkey: string;
      }[];
    }[];
    const w1Vkey = parsedProdApi[0]?.witnesses[0]?.vkey;
    expect(() =>
      validateWitnessAgainstApiTransparencyEnv(config, {
        TRANSPARENCY_ACTIVE_LOG_ID: bundle.activeLogId,
        TRANSPARENCY_WITNESS_CONFIG_JSON: JSON.stringify([
          {
            logId: bundle.activeLogId,
            maxColludingFaults: 1,
            requiredWitnesses: 3,
            witnesses: [
              {
                submissionUrl: "https://witness.tearleads.com/w2",
                vkey: w1Vkey,
              },
            ],
          },
        ]),
      }),
    ).toThrow("must match 'https://witness.tearleads.com/w1'");

    expect(() =>
      validateWitnessAgainstApiTransparencyEnv(config, {
        TRANSPARENCY_ACTIVE_LOG_ID: bundle.activeLogId,
        TRANSPARENCY_WITNESS_CONFIG_JSON: JSON.stringify([
          {
            logId: bundle.activeLogId,
            maxColludingFaults: 1,
            requiredWitnesses: 3,
            witnesses: [
              {
                ed25519PublicKeyBase64: Buffer.alloc(32, 0xac).toString(
                  "base64",
                ),
                submissionUrl: "https://external.witness-network.example/log",
                witnessId: "external.witness-network.example/w1",
              },
            ],
          },
        ]),
      }),
    ).not.toThrow();
  });
});
