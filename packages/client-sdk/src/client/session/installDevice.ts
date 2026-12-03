import type { ApiClient } from "@tearleads/api-client";
import { deviceSignerName, toFingerprint } from "@tearleads/crypto";
import {
  runWithSecurityIncidentReporting,
  type SecurityIncidentReporter,
} from "../../data/shared/securityIncidents";
import {
  attachSecretKeyRefresh,
  deriveUserEncryptionSecretKeys,
} from "../../data/shared/unwrapSecretKeys";
import { loadUserDeviceEnrollment } from "../../data/trustedUserIdentity";
import type { Identity } from "../identity";
import type { Database } from "../runtime/database";
import {
  type DeviceEnrollmentInput,
  enrollUserDevice,
} from "./deviceEnrollment";
import {
  listUserDevices,
  type RemoveUserDeviceOutcome,
  removeUserDevice,
  type UserDeviceSummary,
} from "./deviceManagement";
import {
  type DeviceEncryptionKeyScope,
  EMPTY_SECRET_KEYS,
  initialUserEncryptionKeysState,
  sameEncryptionScope,
  transitionUserEncryptionKeys,
  type UserEncryptionKeysState,
} from "./installDeviceState";
import { sessionLifetime } from "./sessionLifetime";
import type {
  DeviceEnroller,
  DeviceSignInKeyLookup,
  InstallDeviceKey,
  Session,
} from "./sessionTypes";

interface InstallDeviceDependencies {
  readonly api: ApiClient;
  /** The user this install's trust store binds a root signing key to. */
  readonly boundUserId: (rootFingerprint: string) => Promise<string | null>;
  readonly database: Pick<Database, "execSql" | "id" | "status">;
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
     * The install's device key, once enrollment has confirmed the chain
     * names it. Before that, and for a removed install, there is none.
     */
    async deviceSignInKey(rootFingerprint) {
      const ready = store();
      if (!ready) return null;
      const userId = await dependencies.boundUserId(rootFingerprint);
      if (!userId) return null;
      const enrollment = await loadUserDeviceEnrollment(ready.execSql, {
        identityTrustDomain: ready.identityTrustDomain,
        userId,
      });
      if (enrollment?.status !== "enrolled") return null;
      return {
        deviceName: deviceSignerName({
          deviceId: enrollment.deviceId,
          stateHash: enrollment.checkpoint.stateHash,
        }),
        fingerprint: await toFingerprint(
          enrollment.signingKeyPair.signingPublicKey,
        ),
        privateKey: enrollment.signingKeyPair.signingPrivateKey,
      };
    },
    /**
     * Enrollment never decides a sign-in: an unreachable server is only
     * logged, and a chain that fails verification is thrown to the session,
     * which logs it as an error.
     */
    async enrollDevice(input) {
      const ready = store();
      if (!ready) return;
      const { execSql } = ready;
      let enrolledKeyEpochSecrets: readonly Uint8Array[] | null = null;
      const outcome = await enrollUserDevice({
        ...input,
        api: dependencies.api,
        // Bound to this sign-in: a statement after it ends is refused.
        execSql: sessionLifetime(dependencies.session()).bind(execSql),
        identityTrustDomain: ready.identityTrustDomain,
        isCurrent: () => input.isCurrent() && database.execSql === execSql,
        onEnrolledKeyEpochSecrets: (secrets) => {
          enrolledKeyEpochSecrets = secrets;
        },
      });
      const publishKeys = async (secretKeys: readonly Uint8Array[]) => {
        const rootFingerprint = await toFingerprint(
          input.rootSigningKeyPair.signingPublicKey,
        );
        if (!input.isCurrent() || database.execSql !== execSql) return;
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
          input.rootSigningKeyPair.signingPublicKey,
        );
        if (input.isCurrent() && database.execSql === execSql) {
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

/** The signed-in user's devices: what `tearleads.devices` offers a host. */
export interface UserDevices {
  /**
   * The devices the user's chain holds active, oldest first. Rejects when
   * nobody is signed in or the chain cannot be read or does not verify.
   */
  list(): Promise<UserDeviceSummary[]>;
  /**
   * Removes a device: the API ends its sessions and refuses its key. An
   * unreachable server is an outcome; a chain that does not verify rejects.
   */
  remove(deviceId: string): Promise<RemoveUserDeviceOutcome>;
}

type CreateUserDevicesDependencies = Pick<
  InstallDeviceDependencies,
  "api" | "database" | "identityTrustDomain" | "session"
> & {
  readonly identity: Pick<Identity, "snapshot">;
  /** Records a chain that fails verification as a security incident. */
  readonly reportSecurityIncident: SecurityIncidentReporter;
  /**
   * This install is no longer a device of the chain, as the session with
   * `authToken` found out: the device key that session holds signs no more.
   */
  readonly onSelfRemoved: (authToken: string | null) => void;
  /** Called when a non-self removal advances this install's user key epochs. */
  readonly onUserEncryptionKeysChanged?:
    | ((
        scope: DeviceEncryptionKeyScope,
        secretKeys: readonly Uint8Array[],
      ) => void)
    | undefined;
  /** Runs after a non-self removal commits so personal org rotation is recorded/run. */
  readonly onOtherDeviceRemoved?:
    | ((input: {
        readonly execSql: Database["execSql"];
        readonly stillCurrent: () => boolean;
        readonly targetKeyEpoch: number;
        readonly userId: string | null;
      }) => Promise<{ readonly rotated: boolean }>)
    | undefined;
};

interface CommittedOtherDeviceRemoval {
  readonly keyEpochSecrets: readonly Uint8Array[] | null;
  readonly nextKeyEpoch: number;
}

async function settleRemovedDeviceOutcome(
  dependencies: CreateUserDevicesDependencies,
  outcome: RemoveUserDeviceOutcome,
  scope: DeviceEncryptionKeyScope,
  signedIn: () => boolean,
  committedRemoval: CommittedOtherDeviceRemoval | null,
  removalContext: {
    readonly execSql: Database["execSql"];
    readonly userId: string | null;
  },
): Promise<RemoveUserDeviceOutcome> {
  if (outcome.status !== "removed") return outcome;
  if (outcome.thisInstall) {
    if (signedIn()) {
      dependencies.onSelfRemoved(dependencies.session().authToken);
      dependencies.onUserEncryptionKeysChanged?.(scope, []);
    }
    return outcome;
  }
  if (!committedRemoval) return outcome;
  if (committedRemoval.keyEpochSecrets && signedIn()) {
    dependencies.onUserEncryptionKeysChanged?.(
      scope,
      deriveUserEncryptionSecretKeys(committedRemoval.keyEpochSecrets),
    );
  }
  const rotation = await dependencies.onOtherDeviceRemoved?.({
    execSql: removalContext.execSql,
    stillCurrent: signedIn,
    targetKeyEpoch: committedRemoval.nextKeyEpoch,
    userId: removalContext.userId,
  });
  return rotation !== undefined
    ? { ...outcome, personalOrgRotated: rotation.rotated }
    : outcome;
}

export function createUserDevices(
  dependencies: CreateUserDevicesDependencies,
): UserDevices {
  const input = (): DeviceEnrollmentInput => {
    const { database, identity, identityTrustDomain } = dependencies;
    const session = dependencies.session();
    // One identity for the whole operation: a swap ends it.
    const identitySnapshot = identity.snapshot;
    const { encapsulationKeyPair, signingKeyPair } = identitySnapshot;
    const { execSql } = database;
    if (
      !execSql ||
      database.status !== "ready" ||
      !identityTrustDomain ||
      !session.isAuthenticated ||
      !session.userId ||
      !encapsulationKeyPair ||
      !signingKeyPair
    ) {
      throw new Error("Managing devices needs a signed-in session");
    }
    const signedIn = session.captureSignIn();
    return {
      api: dependencies.api,
      // Bound to this sign-in: a statement after it ends is refused.
      execSql: sessionLifetime(session).bind(execSql),
      identityTrustDomain,
      isCurrent: () =>
        signedIn() &&
        database.execSql === execSql &&
        identity.snapshot === identitySnapshot,
      rootRecoveryKeyPair: encapsulationKeyPair,
      rootSigningKeyPair: signingKeyPair,
      userId: session.userId,
    };
  };
  const report = <T>(operation: () => Promise<T>) => {
    const session = dependencies.session();
    return runWithSecurityIncidentReporting(
      dependencies.reportSecurityIncident,
      {
        objectId: session.userId ?? "",
        objectKind: "user",
        operation: "user.devices.manage",
        organizationId: session.organizationId,
      },
      operation,
    );
  };
  return {
    list: async () => report(() => listUserDevices(input())),
    remove: async (deviceId) => {
      // The sign-in the removal runs in, which a verified renewal keeps
      // under a new token. A later sign-in decides its own key.
      const session = dependencies.session();
      const signedIn = session.captureSignIn();
      const removalContext = {
        execSql: dependencies.database.execSql,
        userId: session.userId,
      };
      const scope: DeviceEncryptionKeyScope = {
        databaseId: dependencies.database.id,
        rootFingerprint: dependencies.identity.snapshot.signingFingerprint,
        userId: session.userId,
      };
      let committedRemoval: CommittedOtherDeviceRemoval | null = null;
      const outcome = await report(() =>
        removeUserDevice(
          {
            ...input(),
            onOtherDeviceRemovalCommitted: (committed) => {
              committedRemoval = committed;
            },
          },
          deviceId,
        ),
      );
      return settleRemovedDeviceOutcome(
        dependencies,
        outcome,
        scope,
        signedIn,
        committedRemoval,
        removalContext,
      );
    },
  };
}

/** The session a device key opened: its token, under one root identity. */
export interface DeviceKeySession {
  readonly authToken: string | null;
  readonly rootFingerprint: string | null;
}

/**
 * The device key this install signs access events and write headers with, plus
 * the unwrapped user-key-epoch secret keys held for the active enrolled user.
 *
 * A sign-in adopts the key it signed in with as its session commits: a device
 * key the server accepted, or none for the root key. The key is held for that
 * session alone, and dropped once the session or the root identity is another.
 * So an install signs with its device key only in the session that key
 * opened, and with the root key before a sign-in found the install enrolled,
 * after sign-out, in a session the host restored, and after the server
 * refused the device key.
 */
export class InstallDeviceKeyHolder {
  private held: { key: InstallDeviceKey; session: DeviceKeySession } | null =
    null;
  private encryptionState: UserEncryptionKeysState =
    initialUserEncryptionKeysState();
  private keyRefresher:
    | ((scope: DeviceEncryptionKeyScope) => Promise<readonly Uint8Array[]>)
    | null = null;
  private readonly listeners = new Set<() => void>();

  setUserEncryptionKeyRefresher(
    refresher:
      | ((scope: DeviceEncryptionKeyScope) => Promise<readonly Uint8Array[]>)
      | null,
  ): void {
    this.keyRefresher = refresher;
    if (refresher && this.encryptionState.status === "enrolled") {
      const { keys, scope } = this.encryptionState;
      attachSecretKeyRefresh(keys, () => refresher(scope));
    }
  }

  /**
   * Hears a key being forgotten or user encryption keys updating, so whatever
   * cached runtime crypto reads again.
   */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }

  private forget(): void {
    if (!this.held) return;
    this.held = null;
    this.notify();
  }

  adopt(key: InstallDeviceKey | null, session: DeviceKeySession): void {
    this.held = key ? { key, session } : null;
  }

  for(session: DeviceKeySession): InstallDeviceKey | null {
    return this.opened(session) ? (this.held?.key ?? null) : null;
  }

  adoptUserEncryptionKeys(
    keys: readonly Uint8Array[],
    scope: DeviceEncryptionKeyScope,
  ): void {
    const next = transitionUserEncryptionKeys(
      this.encryptionState,
      keys.length > 0
        ? { type: "adopt_enrolled", scope, keys }
        : { type: "mark_removed", scope },
    );
    if (next === this.encryptionState) return;
    if (next.status === "enrolled" && this.keyRefresher) {
      const refresher = this.keyRefresher;
      attachSecretKeyRefresh(next.keys, () => refresher(next.scope));
    }
    this.encryptionState = next;
    this.notify();
  }

  markUserEncryptionKeysUnenrolled(scope: DeviceEncryptionKeyScope): void {
    const next = transitionUserEncryptionKeys(this.encryptionState, {
      type: "mark_unenrolled",
      scope,
    });
    if (next === this.encryptionState) return;
    this.encryptionState = next;
    this.notify();
  }

  isUnenrolledFor(scope: DeviceEncryptionKeyScope): boolean {
    return (
      this.encryptionState.status === "unenrolled" &&
      sameEncryptionScope(this.encryptionState.scope, scope)
    );
  }

  hasUserEncryptionKeysFor(scope: DeviceEncryptionKeyScope): boolean {
    return (
      this.encryptionState.status !== "unhydrated" &&
      sameEncryptionScope(this.encryptionState.scope, scope)
    );
  }

  encryptionSecretKeysFor(
    scope: DeviceEncryptionKeyScope,
  ): readonly Uint8Array[] {
    return this.encryptionState.status === "enrolled" &&
      sameEncryptionScope(this.encryptionState.scope, scope)
      ? this.encryptionState.keys
      : EMPTY_SECRET_KEYS;
  }

  /** Forgets the key the session with `authToken` opened, if it holds it. */
  forgetSession(authToken: string | null): void {
    if (this.held?.session.authToken === authToken) this.forget();
  }

  /** Forgets keys that do not belong to `session` / `encryptionScope`. */
  keepOnlyFor(
    session: DeviceKeySession,
    encryptionScope?: DeviceEncryptionKeyScope | undefined,
  ): void {
    let changed = false;
    if (this.held && !this.opened(session)) {
      this.held = null;
      changed = true;
    }
    if (encryptionScope) {
      const next = transitionUserEncryptionKeys(this.encryptionState, {
        type: "set_scope",
        scope: encryptionScope,
      });
      if (next !== this.encryptionState) {
        this.encryptionState = next;
        changed = true;
      }
    }
    if (changed) this.notify();
  }

  private opened(session: DeviceKeySession): boolean {
    return (
      this.held !== null &&
      session.authToken !== null &&
      this.held.session.authToken === session.authToken &&
      this.held.session.rootFingerprint === session.rootFingerprint
    );
  }
}

export { retryInstallEnrollment } from "./retryInstallEnrollment";
export type {
  DeviceEncryptionKeyScope,
  RemoveUserDeviceOutcome,
  UserDeviceSummary,
};
