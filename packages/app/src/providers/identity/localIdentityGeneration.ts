import type { EngineIdentityKeys, Tearleads } from "@tearleads/client-sdk";
import { retryWhileDatabaseBusy } from "@tearleads/client-sdk/sqlite";
import { type MutableRefObject, useCallback, useState } from "react";
import { prepareForIdentityTransition } from "./identityRuntimeTransition";

export interface GenerateKeyOptions {
  /**
   * Runs once the new identity's fingerprint is known and before the identity
   * is persisted, so anything a restart must find (say, a pending name
   * prompt) is stored before the identity can be restored without it.
   */
  readonly beforePersist?:
    | ((signingFingerprint: string) => Promise<void>)
    | undefined;
}

/** Generates and installs new identity keys; false once superseded. */
async function installGeneratedIdentity(
  input: {
    readonly clearDatabase?: (() => void) | undefined;
    readonly ensureIdentityDatabaseReady: (
      signingFingerprint: string,
    ) => Promise<void>;
    readonly identityKeys: EngineIdentityKeys;
    readonly persistLocalIdentity: (
      shouldPersist?: () => boolean,
    ) => Promise<void>;
    readonly skipLegacyDatabaseBootstrap?: boolean | undefined;
    readonly tearleads: Tearleads;
  },
  isCurrent: () => boolean,
  options: GenerateKeyOptions | undefined,
): Promise<boolean> {
  const { tearleads } = input;
  const { signingFingerprint, ...keys } = await input.identityKeys.create();
  const wipeGeneratedSecrets = () => {
    keys.signingKeyPair.signingPrivateKey.fill(0);
    keys.encapsulationKeyPair.secretKey.fill(0);
  };
  if (!isCurrent()) {
    wipeGeneratedSecrets();
    return false;
  }
  try {
    await input.ensureIdentityDatabaseReady(signingFingerprint);
  } catch (error) {
    wipeGeneratedSecrets();
    throw error;
  }
  if (!isCurrent()) {
    wipeGeneratedSecrets();
    return false;
  }

  const hadPreviousIdentity = tearleads.identity.signingFingerprint !== null;
  prepareForIdentityTransition(tearleads);
  if (input.skipLegacyDatabaseBootstrap && hadPreviousIdentity) {
    // In rust-engine mode, the old identity's engine is still open until the
    // new fingerprint is published; close it before awaiting `setKeyPairs` so
    // nothing dispatches against the previous identity's database in between.
    input.clearDatabase?.();
  }
  await tearleads.identity.setKeyPairs(keys);
  // In rust-engine mode (`skipLegacyDatabaseBootstrap`), AppRuntimeLifecycleProvider
  // opens the new identity's engine asynchronously after `setKeyPairs` publishes
  // the new fingerprint, and `useBootstrapCryptoSessionContainer` bootstraps its
  // root container once that target database reaches `ready`.
  if (!input.skipLegacyDatabaseBootstrap) {
    // Another tab's transaction can hold the statements off; they did not run,
    // so they run again rather than fail an automatic generation that is not
    // retried until reload (#3360).
    await retryWhileDatabaseBusy(
      () => tearleads.session.bootstrapLocalRootContainer(),
      { isCurrent },
    );
    if (!isCurrent()) {
      return false;
    }
  }

  await options?.beforePersist?.(signingFingerprint);
  if (!isCurrent()) {
    return false;
  }
  await input.persistLocalIdentity(isCurrent);
  return isCurrent();
}

export function useGenerateKey(input: {
  readonly clearDatabase?: (() => void) | undefined;
  readonly ensureIdentityDatabaseReady: (
    signingFingerprint: string,
  ) => Promise<void>;
  readonly generationIdRef: MutableRefObject<number>;
  readonly generationInFlight: MutableRefObject<boolean>;
  readonly identityKeys: EngineIdentityKeys;
  readonly persistLocalIdentity: (
    shouldPersist?: () => boolean,
  ) => Promise<void>;
  readonly skipLegacyDatabaseBootstrap?: boolean | undefined;
  readonly tearleads: Tearleads;
}): {
  generateKey: (options?: GenerateKeyOptions) => Promise<boolean>;
  generatingKey: boolean;
} {
  const [runs, setRuns] = useState(0);
  const {
    clearDatabase,
    ensureIdentityDatabaseReady,
    generationIdRef,
    generationInFlight,
    identityKeys,
    persistLocalIdentity,
    skipLegacyDatabaseBootstrap,
    tearleads,
  } = input;

  const generateKey = useCallback(
    async (options?: GenerateKeyOptions) => {
      // A refused call changes no state: a caller that tries again on every
      // render would otherwise never stop rendering.
      if (generationInFlight.current) {
        return false;
      }

      const generationId = generationIdRef.current + 1;
      generationIdRef.current = generationId;
      generationInFlight.current = true;
      setRuns((count) => count + 1);

      try {
        return await installGeneratedIdentity(
          {
            clearDatabase,
            ensureIdentityDatabaseReady,
            identityKeys,
            persistLocalIdentity,
            skipLegacyDatabaseBootstrap,
            tearleads,
          },
          () => generationIdRef.current === generationId,
          options,
        );
      } catch (error) {
        if (generationIdRef.current !== generationId) {
          return false;
        }

        if (tearleads.identity.signingKeyPair) {
          tearleads.identity.destroy();
        }
        tearleads.logError("Failed to generate identity keys", error);
        return false;
      } finally {
        if (generationIdRef.current === generationId) {
          generationInFlight.current = false;
        }
        setRuns((count) => count - 1);
      }
    },
    [
      clearDatabase,
      ensureIdentityDatabaseReady,
      generationIdRef,
      generationInFlight,
      identityKeys,
      persistLocalIdentity,
      skipLegacyDatabaseBootstrap,
      tearleads,
    ],
  );
  return { generateKey, generatingKey: runs > 0 };
}
