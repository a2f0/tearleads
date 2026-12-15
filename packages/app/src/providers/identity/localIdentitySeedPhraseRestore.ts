import { createIdentityKeyPackage } from "@tearleads/client-sdk";
import { generateIdentityKeyPairsFromSeedPhrase } from "@tearleads/crypto";
import { useCallback } from "react";

async function keyPackageFromSeedPhrase(seedPhrase: string) {
  const derived = generateIdentityKeyPairsFromSeedPhrase(seedPhrase);
  return createIdentityKeyPackage({
    encapsulationKeyPair: derived.encapsulationKeyPair,
    seedPhrase: derived.seedPhrase,
    signingFingerprint: null,
    signingKeyPair: derived.signingKeyPair,
  });
}

export function useRestoreSeedPhrase(input: {
  readonly restoreKeyPackage: (keyPackage: unknown) => Promise<void>;
}): (seedPhrase: string) => Promise<void> {
  return useCallback(
    async (seedPhrase: string) => {
      const keyPackage = await keyPackageFromSeedPhrase(seedPhrase);
      await input.restoreKeyPackage(keyPackage);
    },
    [input.restoreKeyPackage],
  );
}
