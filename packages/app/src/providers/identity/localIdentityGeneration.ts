import type { EngineClient, Tearleads } from "@tearleads/client-sdk";
import { retryWhileDatabaseBusy } from "@tearleads/client-sdk/sqlite";
import {
  createIdentitySeedPhrase,
  generateIdentityKeyPairsFromSeedPhrase,
  toFingerprint,
} from "@tearleads/crypto";
import { type MutableRefObject, useCallback } from "react";
import { bootstrapEngineLocalRootContainer } from "../engine/engineAuthActions";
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
    readonly ensureIdentityDatabaseReady: (
      signingFingerprint: string,
    ) => Promise<void>;
    readonly getEngineClient?: (() => EngineClient | null) | undefined;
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
  const seedPhrase = createIdentitySeedPhrase();
  const { encapsulationKeyPair, signingKeyPair } =
    generateIdentityKeyPairsFromSeedPhrase(seedPhrase);
  const signingFingerprint = await toFingerprint(
    signingKeyPair.signingPublicKey,
  );
  await input.ensureIdentityDatabaseReady(signingFingerprint);
  if (!isCurrent()) {
    return false;
  }

  prepareForIdentityTransition(tearleads);
  await tearleads.identity.setKeyPairs({
    encapsulationKeyPair,
    seedPhrase,
    signingKeyPair,
  });
  const activeEngineClient = input.getEngineClient?.() ?? null;
  if (activeEngineClient) {
    await bootstrapEngineLocalRootContainer(
      activeEngineClient,
      tearleads,
      isCurrent,
    );
    if (!isCurrent()) {
      return false;
    }
  } else if (!input.skipLegacyDatabaseBootstrap) {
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
  readonly ensureIdentityDatabaseReady: (
    signingFingerprint: string,
  ) => Promise<void>;
  readonly generationIdRef: MutableRefObject<number>;
  readonly generationInFlight: MutableRefObject<boolean>;
  readonly getEngineClient?: (() => EngineClient | null) | undefined;
  readonly persistLocalIdentity: (
    shouldPersist?: () => boolean,
  ) => Promise<void>;
  readonly skipLegacyDatabaseBootstrap?: boolean | undefined;
  readonly tearleads: Tearleads;
}): (options?: GenerateKeyOptions) => Promise<boolean> {
  const {
    ensureIdentityDatabaseReady,
    generationIdRef,
    generationInFlight,
    getEngineClient,
    persistLocalIdentity,
    skipLegacyDatabaseBootstrap,
    tearleads,
  } = input;

  return useCallback(
    async (options?: GenerateKeyOptions) => {
      if (generationInFlight.current) {
        return false;
      }

      const generationId = generationIdRef.current + 1;
      generationIdRef.current = generationId;
      generationInFlight.current = true;

      try {
        return await installGeneratedIdentity(
          {
            ensureIdentityDatabaseReady,
            getEngineClient,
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
      }
    },
    [
      ensureIdentityDatabaseReady,
      generationIdRef,
      generationInFlight,
      getEngineClient,
      persistLocalIdentity,
      skipLegacyDatabaseBootstrap,
      tearleads,
    ],
  );
}
