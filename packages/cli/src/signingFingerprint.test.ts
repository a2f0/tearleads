import { expect, test } from "bun:test";
import { createIdentitySeedPhrase } from "@tearleads/crypto";
import {
  deriveIdentity,
  deriveSigningFingerprint,
  isSigningFingerprint,
  shortFingerprint,
} from "./signingFingerprint";

test("deriveIdentity returns matching key pairs and wipes private keys", async () => {
  const seedPhrase = createIdentitySeedPhrase();
  const derived = await deriveIdentity(seedPhrase);

  expect(isSigningFingerprint(derived.signingFingerprint)).toBe(true);
  expect(shortFingerprint(derived.signingFingerprint)).toBe(
    derived.signingFingerprint.slice(0, 12),
  );
  expect(await deriveSigningFingerprint(seedPhrase)).toBe(
    derived.signingFingerprint,
  );
  expect(derived.signingKeyPair.signingPrivateKey.some((b) => b !== 0)).toBe(
    true,
  );
  expect(derived.encapsulationKeyPair.secretKey.some((b) => b !== 0)).toBe(
    true,
  );

  derived.wipe();

  expect(derived.signingKeyPair.signingPrivateKey.every((b) => b === 0)).toBe(
    true,
  );
  expect(derived.encapsulationKeyPair.secretKey.every((b) => b === 0)).toBe(
    true,
  );
});
