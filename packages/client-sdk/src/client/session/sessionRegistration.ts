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
    readonly userId: string;
    readonly keyEpochSecrets: readonly Uint8Array[];
  },
  rootFingerprint: string | null,
): void {
  dependencies.deviceKeys?.adoptUserEncryptionKeys?.(
    deriveUserEncryptionSecretKeys(enrolled.keyEpochSecrets),
    {
      databaseId: dependencies.database.id,
      rootFingerprint,
      userId: enrolled.userId,
    },
  );
}
