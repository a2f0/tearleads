import { deriveUserEncryptionSecretKeys } from "../../data/shared/unwrapSecretKeys";
import { loadUserDeviceEnrollment } from "../../data/trustedUserIdentity";
import type { TearleadsOptions } from "../../TearleadsOptions";
import type { Blobs } from "../blobs";
import { createIdentity, type Identity } from "../identity";
import type {
  DeviceEncryptionKeyScope,
  InstallDeviceKeyHolder,
} from "../session/installDevice";
import type { Session } from "../session/sessionTypes";
import type { Database } from "./database";

export function createTearleadsIdentityFacade(input: {
  readonly blobs: Blobs;
  readonly database: Database;
  readonly getSession: () => Session | null;
  readonly log: (message: string) => void;
  readonly options: TearleadsOptions;
}): Identity {
  return createIdentity(input.options.identity, input.blobs, input.log, {
    assertReadyForGeneration: () => {
      if (input.database.status !== "ready")
        throw new Error("identity.generate requires a ready SQLite database.");
    },
    bootstrapLocalRootContainer: async (isCurrent) => {
      const current = input.getSession();
      if (!current)
        throw new Error("identity.generate requires an initialized session.");
      return current.bootstrapLocalRootContainer(isCurrent);
    },
    getUserId: () => input.getSession()?.userId ?? null,
  });
}

export interface UserEncryptionKeyHydrator {
  hydrate(scope: DeviceEncryptionKeyScope): void;
}

export function createUserEncryptionKeyHydrator(input: {
  readonly currentScope: () => DeviceEncryptionKeyScope;
  readonly database: Database;
  readonly deviceKeys: InstallDeviceKeyHolder;
  readonly identityTrustDomain: string | null;
}): UserEncryptionKeyHydrator {
  let hydratingScopeKey: string | null = null;
  return {
    hydrate(scope) {
      const execSql = input.database.execSql;
      const identityTrustDomain = input.identityTrustDomain;
      if (
        input.database.status !== "ready" ||
        !execSql ||
        !identityTrustDomain ||
        !scope.databaseId ||
        !scope.rootFingerprint ||
        !scope.userId
      ) {
        return;
      }
      if (input.deviceKeys.hasUserEncryptionKeysFor(scope)) return;
      const scopeKey = JSON.stringify([
        scope.databaseId,
        scope.rootFingerprint,
        scope.userId,
      ]);
      if (hydratingScopeKey === scopeKey) return;
      hydratingScopeKey = scopeKey;
      const userId = scope.userId;
      void loadUserDeviceEnrollment(execSql, { identityTrustDomain, userId })
        .then((enrollment) => {
          if (hydratingScopeKey === scopeKey) {
            hydratingScopeKey = null;
          }
          const current = input.currentScope();
          if (
            input.database.execSql !== execSql ||
            current.databaseId !== scope.databaseId ||
            current.rootFingerprint !== scope.rootFingerprint ||
            current.userId !== scope.userId
          ) {
            return;
          }
          if (input.deviceKeys.hasUserEncryptionKeysFor(scope)) return;
          const secretKeys =
            enrollment?.status === "enrolled"
              ? deriveUserEncryptionSecretKeys(enrollment.keyEpochSecrets)
              : [];
          input.deviceKeys.adoptUserEncryptionKeys(secretKeys, scope);
        })
        .catch(() => {
          if (hydratingScopeKey === scopeKey) {
            hydratingScopeKey = null;
          }
        });
    },
  };
}

export function startAutomaticIdentityProvisioning(input: {
  readonly database: Database;
  readonly hasSigningKeyPair: () => boolean;
  readonly generateIdentity: () => Promise<unknown>;
  readonly logError: (message: string | Error, cause?: unknown) => void;
}): void {
  let provisioned = false;
  let provisioningPromise: Promise<void> | null = null;
  let unsubscribe: (() => void) | null = null;
  const stop = () => {
    unsubscribe?.();
    unsubscribe = null;
  };
  const maybeProvision = () => {
    if (provisioned || input.hasSigningKeyPair()) {
      stop();
      return;
    }
    if (provisioningPromise || input.database.status !== "ready") {
      return;
    }
    provisioningPromise = input
      .generateIdentity()
      .then(() => {
        provisioned = true;
        stop();
      })
      .catch((error: unknown) => {
        try {
          input.logError("Automatic identity provisioning failed", error);
        } catch {
          // Keep background provisioning failures from surfacing as unhandled rejections.
        }
      })
      .finally(() => {
        provisioningPromise = null;
      });
  };
  unsubscribe = input.database.subscribe(maybeProvision);
  void Promise.resolve().then(maybeProvision);
}
