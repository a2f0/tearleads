import { describe, expect, test } from "bun:test";
import { generateSigningKeyPair } from "@tearleads/crypto";
import { C2SP_ED25519_SIG_TYPE } from "./c2spNote";
import {
  parseTransparencySigningConfigJson,
  parseTransparencyWitnessConfigJson,
  readTransparencySigningConfigFromEnv,
  validateTransparencyEnvConfig,
  validateTransparencyWitnessPolicy,
} from "./config";
import {
  createTestWitnessTarget,
  formatTestC2spVkey,
} from "./sequencerWitness.testFixtures";

describe("transparency signing and witness policy config validation", () => {
  test("derives ML-DSA-87 keypairs from compact 32-byte seeds fitting inside Cloudflare's 5 KB secret limit", () => {
    const mlDsaSeed = new Uint8Array(32).fill(0x3a);
    const c2spSeed = new Uint8Array(32).fill(0x4b);
    const rawJson = JSON.stringify([
      {
        c2spEd25519SeedBase64: Buffer.from(c2spSeed).toString("base64"),
        logId: "transparency.tearleads.com/v1/prod",
        mlDsa87SeedBase64: Buffer.from(mlDsaSeed).toString("base64"),
      },
    ]);
    expect(Buffer.byteLength(rawJson, "utf8")).toBeLessThan(512);

    const parsed = parseTransparencySigningConfigJson(rawJson);
    const entry = parsed.get("transparency.tearleads.com/v1/prod");
    expect(entry).toBeDefined();
    const expected = generateSigningKeyPair(mlDsaSeed);
    expect(entry?.mlDsa87PublicKey).toEqual(expected.signingPublicKey);
    expect(entry?.mlDsa87SecretKey).toEqual(expected.signingPrivateKey);
    expect(entry?.c2spEd25519Seed).toEqual(c2spSeed);
  });

  test("rejects weak quorum (2M - N <= f), missing/non-numeric maxColludingFaults, duplicate keys, witness=log key, and non-HTTPS URLs", () => {
    const w1 = createTestWitnessTarget("w1.cfg/v1", 0x91);
    const w2 = createTestWitnessTarget("w2.cfg/v1", 0x92);
    const w3 = createTestWitnessTarget("w3.cfg/v1", 0x93);

    // 2-of-3 with f=1 violates 2M - N > f (4 - 3 = 1 <= 1).
    expect(() =>
      validateTransparencyWitnessPolicy({
        logId: "transparency.tearleads.com/v1/prod",
        maxColludingFaults: 1,
        requestTimeoutMs: 5_000,
        requiredWitnesses: 2,
        witnesses: [w1.target, w2.target, w3.target],
      }),
    ).toThrow("2M - N > f");

    // Missing or string maxColludingFaults must NOT silently coerce to 0.
    for (const badFaults of [undefined, "1"]) {
      expect(() =>
        parseTransparencyWitnessConfigJson(
          JSON.stringify([
            {
              logId: "transparency.tearleads.com/v1/prod",
              ...(badFaults === undefined
                ? {}
                : { maxColludingFaults: badFaults }),
              requiredWitnesses: 2,
              witnesses: [
                { submissionUrl: "https://w1.cfg/v1", vkey: w1.vkey },
                { submissionUrl: "https://w2.cfg/v1", vkey: w2.vkey },
                { submissionUrl: "https://w3.cfg/v1", vkey: w3.vkey },
              ],
            },
          ]),
        ),
      ).toThrow("maxColludingFaults");
    }

    // Witness reusing the log's own C2SP Ed25519 public key is refused.
    expect(() =>
      validateTransparencyWitnessPolicy(
        {
          logId: "transparency.tearleads.com/v1/staging",
          maxColludingFaults: 0,
          requestTimeoutMs: 5_000,
          requiredWitnesses: 1,
          witnesses: [w1.target],
        },
        w1.target.ed25519PublicKey,
      ),
    ).toThrow("log's C2SP Ed25519 key");

    // Duplicate witness public key under two different witnessIds is refused.
    expect(() =>
      parseTransparencyWitnessConfigJson(
        JSON.stringify([
          {
            logId: "transparency.tearleads.com/v1/staging",
            maxColludingFaults: 0,
            requiredWitnesses: 2,
            witnesses: [
              {
                ed25519PublicKeyBase64: Buffer.from(
                  w1.target.ed25519PublicKey,
                ).toString("base64"),
                submissionUrl: "https://w1.cfg/v1",
                witnessId: "w1.cfg/v1",
              },
              {
                ed25519PublicKeyBase64: Buffer.from(
                  w1.target.ed25519PublicKey,
                ).toString("base64"),
                submissionUrl: "https://w2.cfg/v1",
                witnessId: "w2.cfg/v1",
              },
            ],
          },
        ]),
      ),
    ).toThrow("reused across witnessIds");

    // Witness policy referencing a logId with no signing entry is refused.
    expect(() =>
      validateTransparencyEnvConfig({
        TRANSPARENCY_LOG_SIGNING_CONFIG_JSON: JSON.stringify([
          {
            logId: "transparency.tearleads.com/v1/prod",
            mlDsa87SeedBase64: Buffer.alloc(32, 0x11).toString("base64"),
          },
        ]),
        TRANSPARENCY_WITNESS_CONFIG_JSON: JSON.stringify([
          {
            logId: "transparency.tearleads.com/v1/typo",
            maxColludingFaults: 0,
            requiredWitnesses: 1,
            witnesses: [{ submissionUrl: "https://w1.cfg/v1", vkey: w1.vkey }],
          },
        ]),
      }),
    ).toThrow("no matching entry");

    // Active transparency log without a matching witness policy is refused so
    // deploys cannot silently leave proof-serving endpoints returning 503.
    expect(() =>
      validateTransparencyEnvConfig({
        TRANSPARENCY_ACTIVE_LOG_ID: "transparency.tearleads.com/v1/prod",
        TRANSPARENCY_LOG_SIGNING_CONFIG_JSON: JSON.stringify([
          {
            c2spEd25519SeedBase64: Buffer.alloc(32, 0x12).toString("base64"),
            logId: "transparency.tearleads.com/v1/prod",
            mlDsa87SeedBase64: Buffer.alloc(32, 0x11).toString("base64"),
          },
        ]),
      }),
    ).toThrow("TRANSPARENCY_WITNESS_CONFIG_JSON");

    // Non-loopback plaintext http:// URL is refused; vkey format works on https://.
    expect(() =>
      parseTransparencyWitnessConfigJson(
        JSON.stringify([
          {
            logId: "transparency.tearleads.com/v1/staging",
            maxColludingFaults: 0,
            requiredWitnesses: 1,
            witnesses: [
              { submissionUrl: "http://remote.example/v1", vkey: w1.vkey },
            ],
          },
        ]),
      ),
    ).toThrow("https://");

    // A C2SP log Ed25519 vkey (0x01) is refused as a witness vkey (requires 0x04).
    const logSigTypeVkey = formatTestC2spVkey(
      "w1.cfg/v1",
      C2SP_ED25519_SIG_TYPE,
      w1.target.ed25519PublicKey,
    );
    expect(() =>
      parseTransparencyWitnessConfigJson(
        JSON.stringify([
          {
            logId: "transparency.tearleads.com/v1/staging",
            maxColludingFaults: 0,
            requiredWitnesses: 1,
            witnesses: [
              { submissionUrl: "https://w1.cfg/v1", vkey: logSigTypeVkey },
            ],
          },
        ]),
      ),
    ).toThrow("0x04");

    const parsedValid = parseTransparencyWitnessConfigJson(
      JSON.stringify([
        {
          logId: "transparency.tearleads.com/v1/staging",
          maxColludingFaults: 0,
          requiredWitnesses: 1,
          witnesses: [{ submissionUrl: "https://w1.cfg/v1/", vkey: w1.vkey }],
        },
      ]),
    );
    expect(
      parsedValid.get("transparency.tearleads.com/v1/staging")?.witnesses[0]
        ?.submissionUrl,
    ).toBe("https://w1.cfg/v1");
  });

  test("refuses two entries for one log", () => {
    const entry = {
      logId: "transparency.tearleads.com/v1/prod",
      mlDsa87SeedBase64: Buffer.alloc(32, 0x31).toString("base64"),
    };
    expect(() =>
      parseTransparencySigningConfigJson(JSON.stringify([entry, entry])),
    ).toThrow(
      "TRANSPARENCY_LOG_SIGNING_CONFIG_JSON has duplicate logId 'transparency.tearleads.com/v1/prod'",
    );
  });

  test("never leaks secret seed material when parsing invalid signing config", () => {
    const secretSentinel = "SUPER_SECRET_SEED_MATERIAL_DO_NOT_LEAK";
    let parseErr = "";
    try {
      parseTransparencySigningConfigJson(
        JSON.stringify([
          {
            logId: "transparency.tearleads.com/v1/staging",
            mlDsa87SeedBase64: secretSentinel,
          },
        ]),
      );
    } catch (error) {
      parseErr = error instanceof Error ? error.message : String(error);
    }
    expect(parseErr).toContain("mlDsa87SeedBase64");
    expect(parseErr).not.toContain(secretSentinel);
  });

  test("memoizes readTransparencySigningConfigFromEnv on process.env and refreshes on change", () => {
    const envKey = "TRANSPARENCY_LOG_SIGNING_CONFIG_JSON";
    const previous = process.env[envKey];
    const rawA = JSON.stringify([
      {
        logId: "transparency.tearleads.com/v1/memo-a",
        mlDsa87SeedBase64: Buffer.alloc(32, 0x31).toString("base64"),
      },
    ]);
    const rawB = JSON.stringify([
      {
        logId: "transparency.tearleads.com/v1/memo-b",
        mlDsa87SeedBase64: Buffer.alloc(32, 0x32).toString("base64"),
      },
    ]);
    try {
      process.env[envKey] = rawA;
      const first = readTransparencySigningConfigFromEnv();
      const second = readTransparencySigningConfigFromEnv();
      expect(second).toBe(first);
      expect(first.has("transparency.tearleads.com/v1/memo-a")).toBe(true);

      process.env[envKey] = rawB;
      const third = readTransparencySigningConfigFromEnv();
      expect(third).not.toBe(first);
      expect(third.has("transparency.tearleads.com/v1/memo-b")).toBe(true);
    } finally {
      if (previous === undefined) {
        delete process.env[envKey];
      } else {
        process.env[envKey] = previous;
      }
    }
  });
});
