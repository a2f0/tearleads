import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as tearleadsCrypto from "@tearleads/crypto";
import { withOfflineStoreSession } from "./offlineSession";
import {
  deriveIdentity,
  deriveSigningFingerprint,
  isSigningFingerprint,
  shortFingerprint,
} from "./signingFingerprint";

const created: string[] = [];

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "tearleads-cli-identity-"));
  created.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of created.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

test("deriveIdentity returns matching key pairs and wipes private keys", async () => {
  const seedPhrase = tearleadsCrypto.createIdentitySeedPhrase();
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

test("withOfflineStoreSession derives identity keys once and wipes them on exit", async () => {
  const seedPhrase = tearleadsCrypto.createIdentitySeedPhrase();
  const dataDir = temporaryDirectory();
  const deriveSpy = spyOn(
    tearleadsCrypto,
    "generateIdentityKeyPairsFromSeedPhrase",
  );
  let capturedSigningPrivateKey: Uint8Array | undefined;
  let capturedEncapsulationSecretKey: Uint8Array | undefined;

  try {
    await withOfflineStoreSession(
      {
        apiBaseUrl: "http://127.0.0.1:1",
        recoveryKey: seedPhrase,
        store: { dataDir, target: "production" },
      },
      async ({ sdk, signingFingerprint }) => {
        expect(sdk.identity.signingFingerprint).toBe(signingFingerprint);
        expect(sdk.identity.rootIdentity?.signingFingerprint).toBe(
          signingFingerprint,
        );
        expect(sdk.identity.seedPhrase).toBe(seedPhrase);
        capturedSigningPrivateKey =
          sdk.identity.signingKeyPair?.signingPrivateKey;
        capturedEncapsulationSecretKey =
          sdk.identity.encapsulationKeyPair?.secretKey;
        expect(capturedSigningPrivateKey?.some((b) => b !== 0)).toBe(true);
        expect(capturedEncapsulationSecretKey?.some((b) => b !== 0)).toBe(true);
      },
    );
    expect(deriveSpy).toHaveBeenCalledTimes(1);
    expect(capturedSigningPrivateKey?.every((b) => b === 0)).toBe(true);
    expect(capturedEncapsulationSecretKey?.every((b) => b === 0)).toBe(true);
  } finally {
    deriveSpy.mockRestore();
  }
});
