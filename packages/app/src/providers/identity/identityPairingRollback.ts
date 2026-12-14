import type { IdentityKeyPackage, Tearleads } from "@tearleads/client-sdk";
import type { MutableRefObject } from "react";
import type { useTearleads } from "../sdk/TearleadsProvider";
import { prepareForIdentityTransition } from "./identityRuntimeTransition";
import type {
  LocalIdentityRepository,
  LocalIdentitySummary,
} from "./localIdentityRegistry";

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

export async function capturePreviousIdentity(input: {
  readonly generationId: number;
  readonly generationIdRef: MutableRefObject<number>;
  readonly localPersistence: LocalIdentityRepository | null | undefined;
  readonly onIdentitiesChanged:
    | ((identities: readonly LocalIdentitySummary[]) => void)
    | undefined;
  readonly persistSessionBeforeIdentityTransition:
    | (() => Promise<void>)
    | undefined;
  readonly previousSigningFingerprint: string;
  readonly tearleads: ReturnType<typeof useTearleads>;
}): Promise<PreviousPairingIdentity> {
  const keyPackage = await input.tearleads.identity.exportKeyPackage();
  assertGenerationCurrent(input.generationIdRef, input.generationId);
  if (keyPackage.signingFingerprint !== input.previousSigningFingerprint) {
    throw new Error(
      "Current identity fingerprint does not match its key package.",
    );
  }
  await input.persistSessionBeforeIdentityTransition?.();
  assertGenerationCurrent(input.generationIdRef, input.generationId);
  const session = { ...input.tearleads.session.snapshot };
  if (input.localPersistence) {
    const identities = await input.localPersistence.upsert(keyPackage);
    assertGenerationCurrent(input.generationIdRef, input.generationId);
    input.onIdentitiesChanged?.(identities);
  }
  return {
    keyPackage,
    session,
    signingFingerprint: input.previousSigningFingerprint,
  };
}

export async function clearPreviousIdentity(input: {
  readonly clearDatabase: (() => void) | undefined;
  readonly tearleads: ReturnType<typeof useTearleads>;
}): Promise<void> {
  prepareForIdentityTransition(input.tearleads);
  input.clearDatabase?.();
  await input.tearleads.identity.setKeyPairs({
    encapsulationKeyPair: null,
    signingKeyPair: null,
  });
}

export async function rollbackPreviousIdentity(input: {
  readonly clearDatabase: (() => void) | undefined;
  readonly ensureIdentityDatabaseReady: (
    signingFingerprint: string,
  ) => Promise<void>;
  readonly generationId: number;
  readonly generationIdRef: MutableRefObject<number>;
  readonly localPersistence: LocalIdentityRepository | null | undefined;
  readonly onIdentitiesChanged:
    | ((identities: readonly LocalIdentitySummary[]) => void)
    | undefined;
  readonly previous: PreviousPairingIdentity;
  readonly tearleads: ReturnType<typeof useTearleads>;
}): Promise<void> {
  if (input.generationIdRef.current !== input.generationId) {
    return;
  }
  try {
    prepareForIdentityTransition(input.tearleads);
    input.clearDatabase?.();
    await input.tearleads.identity.setKeyPairs({
      encapsulationKeyPair: null,
      signingKeyPair: null,
    });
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
      input.onIdentitiesChanged?.(identities);
    }
    input.tearleads.session.setContext(input.previous.session);
  } catch (rollbackError: unknown) {
    input.tearleads.logError(
      "Failed to restore previous identity after pairing",
      rollbackError,
    );
  }
}
