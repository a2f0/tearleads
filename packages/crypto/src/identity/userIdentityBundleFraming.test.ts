import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import fc from "fast-check";
import { KeyingVerificationError } from "../keying/core/verificationError";
import { computeUserIdentityBundleFingerprint } from "./userIdentityBundle";

// The documented identity-link v1 commitment, written out independently of
// the core that now frames and hashes it.
function referenceFingerprint(input: {
  readonly identityTrustDomain: string;
  readonly userId: string;
  readonly signingPublicKey: Uint8Array;
  readonly encapsulationPublicKey: Uint8Array;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        "tearleads.identity-link.v1",
        input.identityTrustDomain,
        input.userId,
        "ML-DSA-87",
        bytesToBase64(input.signingPublicKey),
        "ML-KEM-1024",
        bytesToBase64(input.encapsulationPublicKey),
      ]),
    )
    .digest("hex");
}

const identity = {
  identityTrustDomain: "https://api.example.test/v1",
  userId: "11111111-1111-4111-8111-111111111111",
  signingPublicKey: new Uint8Array(2592).fill(1),
  encapsulationPublicKey: new Uint8Array(1568).fill(2),
};

test("identity bundle fingerprint escapes text exactly as JSON.stringify does", async () => {
  for (const text of [
    "",
    'quote " backslash \\ slash /',
    "\u0000\u0001\b\t\n\u000b\f\r\u001f\u007f",
    "   é 😀 �",
    '","11111111-1111-4111-8111-111111111111',
  ]) {
    for (const changed of [
      { ...identity, identityTrustDomain: text },
      { ...identity, userId: text },
    ]) {
      expect(await computeUserIdentityBundleFingerprint(changed)).toBe(
        referenceFingerprint(changed),
      );
    }
  }
});

test("identity bundle fingerprint matches the documented tuple for any well-formed input", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.string({ unit: "binary", maxLength: 40 }),
      fc.string({ unit: "binary", maxLength: 40 }),
      fc.uint8Array({ maxLength: 64 }),
      fc.uint8Array({ maxLength: 64 }),
      async (
        identityTrustDomain,
        userId,
        signingPublicKey,
        encapsulationPublicKey,
      ) => {
        const input = {
          identityTrustDomain,
          userId,
          signingPublicKey,
          encapsulationPublicKey,
        };
        expect(await computeUserIdentityBundleFingerprint(input)).toBe(
          referenceFingerprint(input),
        );
      },
    ),
    { numRuns: 200 },
  );
});

test("identity bundle fingerprint refuses text that is not well-formed Unicode", async () => {
  // A lone surrogate has no UTF-8 form. Committing to its replacement would
  // give two different identities one fingerprint.
  for (const changed of [
    { ...identity, userId: "11111111-1111-4111-8111-11111111111\ud800" },
    { ...identity, identityTrustDomain: "https://api.example.test/\udc00" },
  ]) {
    const refusal = await computeUserIdentityBundleFingerprint(changed).catch(
      (error: unknown) => error,
    );
    expect(refusal).toBeInstanceOf(KeyingVerificationError);
    expect(refusal).toMatchObject({
      code: "invalid_shape",
      message: expect.stringContaining("must be well-formed Unicode"),
    });
  }
});
