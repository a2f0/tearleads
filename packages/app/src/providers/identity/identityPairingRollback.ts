import type { IdentityKeyPackage, Tearleads } from "@tearleads/client-sdk";
import type { MutableRefObject } from "react";
import { prepareForIdentityTransition } from "./identityRuntimeTransition";
import type { IdentitySwitchDependencies } from "./localIdentityTransition";

export interface PreviousPairingIdentity {
  readonly keyPackage: IdentityKeyPackage;
  readonly session: Tearleads["session"]["snapshot"];
  readonly signingFingerprint: string;
}

function assertGenerationCurrent(
  generationIdRef: MutableRefObject<number>,
  generationId: number,
): void {
  if (generationIdRef.current !== generationId) {
    throw new Error("Identity transition was superseded.");
  }
}

export async function capturePreviousIdentity(
  input: Pick<
    IdentitySwitchDependencies,
    | "generationIdRef"
    | "localPersistence"
    | "onIdentitiesChanged"
    | "persistSessionBeforeIdentityTransition"
    | "tearleads"
  > & {
    readonly generationId: number;
    readonly previousSigningFingerprint: string;
  },
): Promise<PreviousPairingIdentity> {
  const keyPackage = await input.tearleads.identity.exportKeyPackage();
  assertGenerationCurrent(input.generationIdRef, input.generationId);
  if (keyPackage.signingFingerprint !== input.previousSigningFingerprint) {
    throw new Error(
      "Current identity fingerprint does not match its key package.",
    );
  }
  await input.persistSessionBeforeIdentityTransition();
  assertGenerationCurrent(input.generationIdRef, input.generationId);
  const session = { ...input.tearleads.session.snapshot };
  if (input.localPersistence) {
    const identities = await input.localPersistence.upsert(keyPackage);
    assertGenerationCurrent(input.generationIdRef, input.generationId);
    input.onIdentitiesChanged(identities);
  }
  return {
    keyPackage,
    session,
    signingFingerprint: input.previousSigningFingerprint,
  };
}

export async function clearPreviousIdentity(
  input: Pick<IdentitySwitchDependencies, "clearDatabase" | "tearleads">,
): Promise<void> {
  prepareForIdentityTransition(input.tearleads);
  input.clearDatabase();
  await input.tearleads.identity.setKeyPairs({
    encapsulationKeyPair: null,
    signingKeyPair: null,
  });
}

export async function rollbackPreviousIdentity(
  input: Pick<
    IdentitySwitchDependencies,
    | "clearDatabase"
    | "ensureIdentityDatabaseReady"
    | "generationIdRef"
    | "localPersistence"
    | "onIdentitiesChanged"
    | "tearleads"
  > & {
    readonly generationId: number;
    readonly previous: PreviousPairingIdentity;
  },
): Promise<void> {
  if (input.generationIdRef.current !== input.generationId) {
    return;
  }
  try {
    await clearPreviousIdentity(input);
    assertGenerationCurrent(input.generationIdRef, input.generationId);
    const restored = await input.tearleads.identity.importKeyPackage(
      input.previous.keyPackage,
    );
    assertGenerationCurrent(input.generationIdRef, input.generationId);
    if (
      restored &&
      restored.signingFingerprint !== input.previous.signingFingerprint
    ) {
      throw new Error("Identity fingerprint does not match its key package.");
    }
    await input.ensureIdentityDatabaseReady(input.previous.signingFingerprint);
    assertGenerationCurrent(input.generationIdRef, input.generationId);
    if (input.localPersistence) {
      const identities = await input.localPersistence.setActive(
        input.previous.signingFingerprint,
      );
      assertGenerationCurrent(input.generationIdRef, input.generationId);
      input.onIdentitiesChanged(identities);
    }
    input.tearleads.session.setContext(input.previous.session);
  } catch (rollbackError: unknown) {
    input.tearleads.logError(
      "Failed to restore previous identity after pairing",
      rollbackError,
    );
  }
}
