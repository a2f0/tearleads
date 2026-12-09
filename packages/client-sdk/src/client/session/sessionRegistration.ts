import type { UserDeviceChainProgress } from "@tearleads/crypto";
import { deriveUserEncryptionSecretKeys } from "../../data/shared/unwrapSecretKeys";
import { registerIdentity as registerIdentityWorkflow } from "../../workflows/registration";
import { Unavailable } from "./deviceChainRead";
import { normalizeDeviceDescriptor } from "./deviceDescriptorInput";
import { registrationSessionResult } from "./sessionContext";
import {
  registrationKeyAlreadyBound,
  requireRegistrationIdentityPinner,
  requireSessionTrustDomain,
} from "./sessionIdentityTrust";
import { commitSessionRootAcknowledgment } from "./sessionRootAuthority";
import type {
  RegisterIdentityOptions,
  Session,
  SessionDependencies,
  SessionRegistrationRefusal,
  SessionRegistrationResult,
} from "./sessionTypes";

/**
 * The descriptor to seal into the genesis entry. Registration has no
 * `unavailable` outcome, so one it cannot seal rejects with a RangeError
 * before anything is read or sent.
 */
function registrationDeviceDescriptor(options: RegisterIdentityOptions) {
  try {
    return normalizeDeviceDescriptor(options.deviceDescriptor);
  } catch (error) {
    if (error instanceof Unavailable) throw new RangeError(error.message);
    throw error;
  }
}

function resolveRegistrationPreconditions(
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
    readonly encapsulationKeyFingerprint: string;
    readonly userId: string;
    readonly keyEpochSecrets: readonly Uint8Array[];
    readonly progress: UserDeviceChainProgress;
  },
  rootFingerprint: string | null,
  rootKeys: {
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
  if (rootFingerprint) {
    try {
      dependencies.onUserDeviceChainSeeded?.({
        encapsulationKeyFingerprint: enrolled.encapsulationKeyFingerprint,
        encapsulationPublicKey: rootKeys.encapsulationPublicKey,
        progress: enrolled.progress,
        signingFingerprint: rootFingerprint,
        signingPublicKey: rootKeys.signingPublicKey,
        userId: enrolled.userId,
      });
    } catch (error) {
      dependencies.logError(
        "Failed to seed local device chain cache after registration",
        error,
      );
    }
  }
}

export async function registerSessionIdentity(
  dependencies: SessionDependencies,
  session: Session,
  options: RegisterIdentityOptions,
): Promise<SessionRegistrationResult | SessionRegistrationRefusal | null> {
  const deviceDescriptor = registrationDeviceDescriptor(options);
  const preconditions = resolveRegistrationPreconditions(
    dependencies,
    session.containerId,
  );
  if (!preconditions) return null;
  const {
    containerId,
    dbClient,
    encapsulationKeyPair,
    identitySnapshot,
    signingKeyPair,
  } = preconditions;
  const sessionCurrent = session.captureSignIn();
  const isCurrent = () =>
    sessionCurrent() && dependencies.identity.snapshot === identitySnapshot;
  const pinLocalUserIdentity = requireRegistrationIdentityPinner({
    identity: dependencies.identity,
    identitySnapshot,
    isCurrent,
    onUserIdentityAvailable: dependencies.onUserIdentityAvailable,
  });
  const keyBound = await registrationKeyAlreadyBound(
    dependencies,
    identitySnapshot.signingFingerprint,
  );
  if (!isCurrent()) return null;
  if (keyBound) return keyBound;

  let response: Awaited<ReturnType<typeof registerIdentityWorkflow>>;
  try {
    response = await registerIdentityWorkflow({
      ...options,
      deviceDescriptor,
      identityTrustDomain: requireSessionTrustDomain(dependencies),
      apiClient: dependencies.api,
      containerId,
      dbClient,
      documentProjectors: dependencies.documentProjectors,
      encapsulationKeyPair,
      isIdentityCurrent: isCurrent,
      log: dependencies.log,
      logError: dependencies.logError,
      onDeviceEnrolled: (enrolled) =>
        adoptEnrolledUserEncryptionKeys(
          dependencies,
          enrolled,
          identitySnapshot.signingFingerprint,
          {
            encapsulationPublicKey: encapsulationKeyPair.publicKey,
            signingPublicKey: signingKeyPair.signingPublicKey,
          },
        ),
      pinLocalUserIdentity,
      primeProvisionedState: dependencies.primeProvisionedState,
      provisionedSystemContainers: dependencies.provisionedSystemContainers,
      signingKeyFingerprint: identitySnapshot.signingFingerprint,
      signingKeyPair,
    });
  } catch (error: unknown) {
    dependencies.logError("Identity registration failed", error);
    throw error;
  }

  if (!isCurrent()) return null;
  if (!response) {
    dependencies.log("Registration failed");
    return null;
  }

  // The workflow pinned `response.userId` once the server confirmed it,
  // under the same currency check as above.
  await commitSessionRootAcknowledgment({
    context: {
      containerId: response.rootContainerId,
      defaultOrganizationId: response.organizationId,
      organizationId: response.organizationId,
      pendingInitialSignIn: true,
      userId: response.userId,
    },
    reporter: dependencies.reportSecurityIncident,
    root: response,
    session,
    signingFingerprint: identitySnapshot.signingFingerprint,
  });

  return registrationSessionResult(response);
}
