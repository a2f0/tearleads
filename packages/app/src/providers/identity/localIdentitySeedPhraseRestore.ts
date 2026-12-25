import {
  createIdentityKeyPackage,
  type EngineIdentityKeys,
} from "@tearleads/client-sdk";
import { useCallback } from "react";

export function useRestoreSeedPhrase(input: {
  readonly identityKeys: EngineIdentityKeys;
  readonly restoreKeyPackage: (keyPackage: unknown) => Promise<void>;
}): (seedPhrase: string) => Promise<void> {
  const { identityKeys, restoreKeyPackage } = input;
  return useCallback(
    async (seedPhrase: string) => {
      await restoreKeyPackage(
        await createIdentityKeyPackage(await identityKeys.derive(seedPhrase)),
      );
    },
    [identityKeys, restoreKeyPackage],
  );
}
