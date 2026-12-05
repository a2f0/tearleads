import type { ApiClient } from "@tearleads/api-client";
import { deriveUserEncryptionSecretKeys } from "../../data/shared/unwrapSecretKeys";
import type { Identity } from "../identity";
import type { Database } from "../runtime/database";
import { enrollUserDevice } from "./deviceEnrollment";
import type { DeviceEncryptionKeyScope } from "./installDeviceState";
import { sessionLifetime } from "./sessionLifetime";
import type { Session } from "./sessionTypes";

/**
 * Retries device enrollment for an authenticated install whose initial
 * post-login enrollment failed transiently (e.g. offline or timed out).
 */
export async function retryInstallEnrollment(input: {
  readonly api: ApiClient;
  readonly database: Database;
  readonly deviceKeys: {
    adoptUserEncryptionKeys(
      keys: readonly Uint8Array[],
      scope: DeviceEncryptionKeyScope,
    ): void;
  };
  readonly identity: Identity;
  readonly identityTrustDomain: string;
  readonly onEnrolledKeysReady: (
    scope: DeviceEncryptionKeyScope,
    keyEpochCount: number,
  ) => void;
  readonly scope: DeviceEncryptionKeyScope;
  readonly session: Session;
}): Promise<"enrolled" | "removed" | "unavailable" | "superseded"> {
  const execSql = input.database.execSql;
  const identitySnapshot = input.identity.snapshot;
  const { encapsulationKeyPair, rootIdentity, signingKeyPair } =
    identitySnapshot;
  const resolvedRootIdentity =
    rootIdentity ??
    (signingKeyPair && encapsulationKeyPair
      ? {
          encapsulationPublicKey: encapsulationKeyPair.publicKey,
          signingPublicKey: signingKeyPair.signingPublicKey,
        }
      : null);
  if (
    input.database.status !== "ready" ||
    !execSql ||
    !input.session.isAuthenticated ||
    !input.scope.userId ||
    input.session.userId !== input.scope.userId ||
    !resolvedRootIdentity
  ) {
    return "superseded";
  }
  const signedIn = input.session.captureSignIn();
  const isCurrent = () =>
    signedIn() &&
    input.database.status === "ready" &&
    input.database.execSql === execSql &&
    input.identity.snapshot === identitySnapshot;
  const captured: { secrets: readonly Uint8Array[] | null } = { secrets: null };
  const outcome = await enrollUserDevice({
    api: input.api,
    execSql: sessionLifetime(input.session).bind(execSql),
    identityTrustDomain: input.identityTrustDomain,
    isCurrent,
    onEnrolledKeyEpochSecrets: (secrets) => {
      captured.secrets = secrets;
    },
    rootIdentity: {
      rootRecoveryPublicKey: resolvedRootIdentity.encapsulationPublicKey,
      rootSigningPublicKey: resolvedRootIdentity.signingPublicKey,
    },
    rootRecoveryKeyPair: encapsulationKeyPair,
    rootSigningKeyPair: signingKeyPair,
    userId: input.scope.userId,
  });
  if (!isCurrent()) return "superseded";
  if (outcome.status === "removed") {
    input.deviceKeys.adoptUserEncryptionKeys([], input.scope);
    return "removed";
  }
  if (outcome.status === "enrolled" && captured.secrets) {
    input.deviceKeys.adoptUserEncryptionKeys(
      deriveUserEncryptionSecretKeys(captured.secrets),
      input.scope,
    );
    input.onEnrolledKeysReady(input.scope, captured.secrets.length);
    return "enrolled";
  }
  return outcome.status === "unavailable" ? "unavailable" : "superseded";
}
