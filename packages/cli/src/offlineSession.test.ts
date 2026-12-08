import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createIdentitySeedPhrase } from "@tearleads/crypto";
import { withOfflineStoreSession } from "./offlineSession";
import * as signingFingerprintModule from "./signingFingerprint";

const created: string[] = [];

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "tearleads-cli-offline-"));
  created.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of created.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

test("withOfflineStoreSession reuses one derived identity and wipes keys on exit", async () => {
  const seedPhrase = createIdentitySeedPhrase();
  const dataDir = temporaryDirectory();
  const originalDeriveIdentity = signingFingerprintModule.deriveIdentity;
  let derived: signingFingerprintModule.DerivedIdentity | undefined;
  const deriveSpy = spyOn(
    signingFingerprintModule,
    "deriveIdentity",
  ).mockImplementation(async (recoveryKey) => {
    derived = await originalDeriveIdentity(recoveryKey);
    return derived;
  });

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
        // Same key-pair objects prove the SDK did not re-derive from the phrase.
        expect(sdk.identity.signingKeyPair).toBe(
          derived?.signingKeyPair ?? null,
        );
        expect(sdk.identity.encapsulationKeyPair).toBe(
          derived?.encapsulationKeyPair ?? null,
        );
        expect(
          derived?.signingKeyPair.signingPrivateKey.some((b) => b !== 0),
        ).toBe(true);
        expect(
          derived?.encapsulationKeyPair.secretKey.some((b) => b !== 0),
        ).toBe(true);
      },
    );
    expect(deriveSpy).toHaveBeenCalledTimes(1);
    expect(
      derived?.signingKeyPair.signingPrivateKey.every((b) => b === 0),
    ).toBe(true);
    expect(derived?.encapsulationKeyPair.secretKey.every((b) => b === 0)).toBe(
      true,
    );
  } finally {
    deriveSpy.mockRestore();
  }
});
