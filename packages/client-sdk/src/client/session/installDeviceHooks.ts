import {
  deviceSignerName,
  toFingerprint,
  type UserDeviceDescriptor,
} from "@tearleads/crypto";
import { deriveUserEncryptionSecretKeys } from "../../data/shared/unwrapSecretKeys";
import { isSameReadyDatabase } from "../../data/sqlite/availability/databaseUnavailable";
import {
  loadUserDeviceEnrollment,
  type UserDeviceEnrollment,
} from "../../data/trustedUserIdentity";
import type { Database } from "../runtime/database";
import {
  type DeviceEnrollmentInput,
  enrollUserDevice,
} from "./deviceEnrollment";
import type { DeviceEncryptionKeyScope } from "./installDeviceState";
import { sessionLifetime } from "./sessionLifetime";
import type {
  DeviceEnroller,
  DeviceSignInKeyLookup,
  InstallDeviceKey,
  Session,
} from "./sessionTypes";

/**
 * The key an enrolled install signs in and signs its artifacts with, under a
 * name citing the chain state its enrollment last verified.
 */
export async function enrolledInstallDeviceKey(
  enrollment: UserDeviceEnrollment & { readonly status: "enrolled" },
): Promise<InstallDeviceKey> {
  const { signingPrivateKey, signingPublicKey } = enrollment.signingKeyPair;
  return {
    deviceName: deviceSignerName({
      deviceId: enrollment.deviceId,
      stateHash: enrollment.checkpoint.stateHash,
    }),
    fingerprint: await toFingerprint(signingPublicKey),
    privateKey: signingPrivateKey,
    publicKey: signingPublicKey,
  };
}

export interface InstallDeviceDependencies {
  readonly api: DeviceEnrollmentInput["api"];
  /** The user this install's trust store binds a root signing key to. */
  readonly boundUserId: (rootFingerprint: string) => Promise<string | null>;
  readonly database: Pick<Database, "execSql" | "id" | "status">;
  /** What this install is, sealed into its entry when a sign-in adds it. */
  readonly descriptor?: UserDeviceDescriptor | null | undefined;
  readonly identityTrustDomain: string | null;
  readonly log: (message: string) => void;
  /** Schedules retry when initial post-login enrollment fails transiently. */
  readonly onEnrollmentDeferred?:
    | ((scope: DeviceEncryptionKeyScope) => void)
    | undefined;
  /** Updates in-memory user encryption epoch keys when enrollment settles. */
  readonly onUserEncryptionKeysChanged?:
    | ((
        scope: DeviceEncryptionKeyScope,
        secretKeys: readonly Uint8Array[],
      ) => void)
    | undefined;
  /** The session, which is created after these hooks are. */
  readonly session: () => Session;
}

/**
 * The session's two hooks into this install's place in its user's device
 * chain (#3503): the key it signs in with, and enrollment after a sign-in.
 * Both need a ready local database and a stable trust domain, and do nothing
 * without them.
 */
export function createInstallDeviceHooks(
  dependencies: InstallDeviceDependencies,
): {
  readonly deviceSignInKey: DeviceSignInKeyLookup;
  readonly enrollDevice: DeviceEnroller;
} {
  const { database, identityTrustDomain } = dependencies;
  const store = () =>
    database.execSql && database.status === "ready" && identityTrustDomain
      ? { execSql: database.execSql, identityTrustDomain }
      : null;
  return {
    /**
     * Resolves how this install may sign in:
     * - `enrolled`: use the install's own device key.
     * - `removed`: this install was removed; never silently fall back to root.
     * - `unavailable`: the local database or trust domain is not ready, so
     *   sign-in must fail closed instead of falling back to a root key.
     * - `not_enrolled`: ready database with no enrollment yet (or an initial
     *   pre-commit `pending` row never confirmed on the chain).
     */
    async deviceSignInKey(rootFingerprint) {
      const ready = store();
      if (!ready) return { status: "unavailable" };
      const userId = await dependencies.boundUserId(rootFingerprint);
      if (!userId) return { status: "not_enrolled" };
      const enrollment = await loadUserDeviceEnrollment(ready.execSql, {
        identityTrustDomain: ready.identityTrustDomain,
        userId,
      });
      if (enrollment?.status === "removed") {
        return { status: "removed" };
      }
      if (enrollment?.status !== "enrolled") {
        return { status: "not_enrolled" };
      }
      return {
        key: await enrolledInstallDeviceKey(enrollment),
        status: "enrolled",
      };
    },
    /**
     * Enrollment never decides a sign-in: an unreachable server or transient
     * local database failure is only logged, and a chain that fails
     * verification is thrown to the session, which records it as a security
     * incident and logs it as an error.
     */
    async enrollDevice(input) {
      const ready = store();
      if (!ready) return;
      const { execSql } = ready;
      const isDatabaseReady = () => isSameReadyDatabase(database, execSql);
      let enrolledKeyEpochSecrets: readonly Uint8Array[] | null = null;
      const outcome = await enrollUserDevice({
        ...input,
        api: dependencies.api,
        descriptor: dependencies.descriptor,
        // Bound to this sign-in: a statement after it ends is refused.
        execSql: sessionLifetime(dependencies.session()).bind(execSql),
        identityTrustDomain: ready.identityTrustDomain,
        isCurrent: () => input.isCurrent() && isDatabaseReady(),
        onEnrolledKeyEpochSecrets: (secrets) => {
          enrolledKeyEpochSecrets = secrets;
        },
      });
      const publishKeys = async (secretKeys: readonly Uint8Array[]) => {
        const rootFingerprint = await toFingerprint(
          input.rootIdentity.rootSigningPublicKey,
        );
        if (!input.isCurrent() || !isDatabaseReady()) return;
        dependencies.onUserEncryptionKeysChanged?.(
          { databaseId: database.id, rootFingerprint, userId: input.userId },
          secretKeys,
        );
      };
      if (outcome.status === "enrolled" && enrolledKeyEpochSecrets) {
        await publishKeys(
          deriveUserEncryptionSecretKeys(enrolledKeyEpochSecrets),
        );
      } else if (outcome.status === "unavailable") {
        dependencies.log(`Device enrollment deferred: ${outcome.reason}`);
        const rootFingerprint = await toFingerprint(
          input.rootIdentity.rootSigningPublicKey,
        );
        if (input.isCurrent() && isDatabaseReady()) {
          dependencies.onEnrollmentDeferred?.({
            databaseId: database.id,
            rootFingerprint,
            userId: input.userId,
          });
        }
      } else if (outcome.status === "removed") {
        await publishKeys([]);
        dependencies.log(
          "This device was removed from the account's device chain",
        );
      }
    },
  };
}
