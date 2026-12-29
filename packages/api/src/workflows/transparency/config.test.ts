import { describe, expect, test } from "bun:test";
import { generateSigningKeyPair } from "@tearleads/crypto";
import {
  parseTransparencySigningConfigJson,
  parseTransparencyWitnessConfigJson,
  validateTransparencyWitnessPolicy,
} from "./config";
import { createTestWitnessTarget } from "./sequencerWitness.testFixtures";

describe("transparency signing and witness policy config validation", () => {
  test("rejects weak quorum (2M - N <= f), duplicate witness keys, witness=log key, and non-HTTPS URLs", () => {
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

  test("never leaks secret key material when parsing invalid signing config", () => {
    const secretSentinel = "SUPER_SECRET_KEY_MATERIAL_DO_NOT_LEAK";
    const keyPair = generateSigningKeyPair(new Uint8Array(32).fill(0x99));
    let parseErr = "";
    try {
      parseTransparencySigningConfigJson(
        JSON.stringify([
          {
            logId: "transparency.tearleads.com/v1/staging",
            mlDsa87PublicKeyBase64: Buffer.from(
              keyPair.signingPublicKey,
            ).toString("base64"),
            mlDsa87SecretKeyBase64: secretSentinel,
          },
        ]),
      );
    } catch (error) {
      parseErr = error instanceof Error ? error.message : String(error);
    }
    expect(parseErr).toContain("mlDsa87SecretKeyBase64");
    expect(parseErr).not.toContain(secretSentinel);
  });
});
