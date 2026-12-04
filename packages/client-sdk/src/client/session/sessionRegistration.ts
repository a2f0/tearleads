import type { UserDeviceChainProgress } from "@tearleads/crypto";
import { deriveUserEncryptionSecretKeys } from "../../data/shared/unwrapSecretKeys";
import type { SessionDependencies } from "./sessionTypes";

export function resolveRegistrationPreconditions(
  dependencies: SessionDependencies,
  containerId: string | null,
) {
  if (!containerId) {
    dependencies.log("Registration skipped: container id is unavailable");
    return null;
  }
  const identitySnapshot = dependencies.identity.snapshot;
  const signingKeyPair = identitySnapshot.signingKeyPair;
  if (!signingKeyPair) {
    dependencies.log("Registration skipped: signing key is unavailable");
    return null;
  }
  const encapsulationKeyPair = identitySnapshot.encapsulationKeyPair;
  if (!encapsulationKeyPair) {
    dependencies.log("Registration skipped: encapsulation key is unavailable");
    return null;
  }
  const dbClient = dependencies.database.client;
  if (!dbClient) {
    dependencies.log("Registration skipped: database client is unavailable");
    return null;
  }
  return {
    containerId,
    dbClient,
    encapsulationKeyPair,
    identitySnapshot,
    signingKeyPair,
  };
}

export function adoptEnrolledUserEncryptionKeys(
  dependencies: SessionDependencies,
  enrolled: {
    readonly encapsulationKeyFingerprint?: string | undefined;
    readonly userId: string;
    readonly keyEpochSecrets: readonly Uint8Array[];
    readonly progress?: UserDeviceChainProgress | undefined;
  },
  rootFingerprint: string | null,
  rootKeys?: {
    readonly encapsulationPublicKey: Uint8Array;
    readonly signingPublicKey: Uint8Array;
  },
): void {
  dependencies.deviceKeys?.adoptUserEncryptionKeys?.(
    deriveUserEncryptionSecretKeys(enrolled.keyEpochSecrets),
    {
      databaseId: dependencies.database.id,
      rootFingerprint,
      userId: enrolled.userId,
    },
  );
  if (
    enrolled.progress &&
    enrolled.encapsulationKeyFingerprint &&
    rootFingerprint &&
    rootKeys
  ) {
    dependencies.onUserDeviceChainSeeded?.({
      encapsulationKeyFingerprint: enrolled.encapsulationKeyFingerprint,
      encapsulationPublicKey: rootKeys.encapsulationPublicKey,
      progress: enrolled.progress,
      signingFingerprint: rootFingerprint,
      signingPublicKey: rootKeys.signingPublicKey,
      userId: enrolled.userId,
    });
  }
}
