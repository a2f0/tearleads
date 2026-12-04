import type { ApiClient } from "@tearleads/api-client";
import { deviceSignerName, toFingerprint } from "@tearleads/crypto";
import {
  runWithSecurityIncidentReporting,
  type SecurityIncidentReporter,
} from "../../data/shared/securityIncidents";
import { deriveUserEncryptionSecretKeys } from "../../data/shared/unwrapSecretKeys";
import {
  type LocalUserIdentityCandidate,
  loadUserDeviceEnrollment,
} from "../../data/trustedUserIdentity";
import type { Identity } from "../identity";
import type { Database } from "../runtime/database";
import { enrollUserDevice } from "./deviceEnrollment";
import {
  listUserDevices,
  type RemoveUserDeviceOutcome,
  removeUserDevice,
  type UserDeviceSummary,
} from "./deviceManagement";
import {
  type ApproveDevicePairingOutcome,
  approveDevicePairing,
  type DevicePairingApproverInput,
  type DevicePairingCandidate,
  type InspectDevicePairingOutcome,
  inspectDevicePairing,
} from "./devicePairing";
import { createDevicePairingInitiator } from "./devicePairingInitiator";
import type {
  DevicePairingSessionCommitter,
  FinishDevicePairingOptions,
  FinishDevicePairingOutcome,
  PollDevicePairingOutcome,
  StartDevicePairingOutcome,
  StartedDevicePairing,
} from "./devicePairingTypes";
import {
  type RecoverWithSeedPhraseOptions,
  type RecoverWithSeedPhraseOutcome,
  recoverUserDeviceWithSeedPhrase,
} from "./deviceRecovery";
import { type RenameUserDeviceOutcome, renameUserDevice } from "./deviceRename";
import type { DeviceEncryptionKeyScope } from "./installDeviceState";
import { sessionLifetime } from "./sessionLifetime";
import type {
  DeviceEnroller,
  DeviceSignInKeyLookup,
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
        publicKey: enrollment.signingKeyPair.signingPublicKey,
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
          input.rootIdentity.rootSigningPublicKey,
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
          input.rootIdentity.rootSigningPublicKey,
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

/** The signed-in user's devices and pairing workflow: what `tearleads.devices` offers a host. */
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
  /**
   * Renames an active device (or clears its label when null/empty) by sealing
   * the label under the current key epoch and committing a successor state.
   */
  rename(
    deviceId: string,
    label: string | null,
  ): Promise<RenameUserDeviceOutcome>;
  /**
   * Approving device: parses a scanned or pasted pairing token, fetches the
   * pending rendezvous, and verifies the new device's self-signature and
   * out-of-band commitment.
   */
  inspectPairing(rawToken: string): Promise<InspectDevicePairingOutcome>;
  /**
   * Approving device: commits the verified candidate device onto the user's
   * device chain and completes the rendezvous with an HMAC-authenticated root
   * identity payload.
   */
  approvePairing(
    candidate: DevicePairingCandidate,
    options?: { readonly label?: string | null | undefined },
  ): Promise<ApproveDevicePairingOutcome>;
  /**
   * New device: generates fresh device keys inside the SDK, opens a pairing
   * rendezvous, and returns the public QR token and SAS code.
   */
  startPairing(): Promise<StartDevicePairingOutcome>;
  /**
   * New device: polls the rendezvous status and verifies the approver's HMAC
   * tag once approved.
   */
  pollPairing(pairingId: string): Promise<PollDevicePairingOutcome>;
  /**
   * New device: authenticates with the newly approved device key, verifies the
   * user's device chain, unwraps key epochs, adopts a seedless device-backed
   * identity, and commits the authenticated session.
   */
  finishPairing(
    pairingId: string,
    options?: FinishDevicePairingOptions,
  ): Promise<FinishDevicePairingOutcome>;
  /**
   * New device: discards local pairing keys and cancels the server rendezvous.
   */
  cancelPairing(pairingId: string): Promise<void>;
  /**
   * Explicit cold recovery: derives root keys transiently from a recovery
   * phrase, enrolls a brand-new device (optionally removing prior devices),
   * discards the root keys from memory, and opens a device-backed session.
   */
  recoverWithSeedPhrase(
    seedPhrase: string,
    options?: RecoverWithSeedPhraseOptions,
  ): Promise<RecoverWithSeedPhraseOutcome>;
}

type CreateUserDevicesDependencies = Pick<
  InstallDeviceDependencies,
  "api" | "database" | "identityTrustDomain" | "session"
> & {
  readonly commitAuthenticatedSession?:
    | DevicePairingSessionCommitter
    | undefined;
  readonly identity: Pick<Identity, "snapshot"> &
    Partial<Pick<Identity, "setDeviceBackedIdentity">>;
  readonly pinLocalUserIdentity?:
    | ((
        userId: string,
        candidate: LocalUserIdentityCandidate,
        assertCurrent?: () => void,
      ) => Promise<void>)
    | undefined;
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

function buildDeviceApproverInput(
  dependencies: CreateUserDevicesDependencies,
): DevicePairingApproverInput {
  const { database, identity, identityTrustDomain } = dependencies;
  const session = dependencies.session();
  // One identity for the whole operation: a swap ends it.
  const identitySnapshot = identity.snapshot;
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
  const { execSql } = database;
  if (
    !execSql ||
    database.status !== "ready" ||
    !identityTrustDomain ||
    !session.isAuthenticated ||
    !session.userId ||
    !resolvedRootIdentity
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
    rootIdentity: {
      rootRecoveryPublicKey: resolvedRootIdentity.encapsulationPublicKey,
      rootSigningPublicKey: resolvedRootIdentity.signingPublicKey,
    },
    rootRecoveryKeyPair: encapsulationKeyPair,
    rootSigningKeyPair: signingKeyPair,
    userId: session.userId,
  };
}

async function runRemoveDeviceOperation(
  dependencies: CreateUserDevicesDependencies,
  report: <T>(operation: () => Promise<T>) => Promise<T>,
  input: () => DevicePairingApproverInput,
  deviceId: string,
): Promise<RemoveUserDeviceOutcome> {
  // The sign-in the removal runs in, which a verified renewal keeps under a
  // new token. A later sign-in decides its own key.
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
}

export function createUserDevices(
  dependencies: CreateUserDevicesDependencies,
): UserDevices {
  const input = () => buildDeviceApproverInput(dependencies);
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
  const commitAuthenticatedSession: DevicePairingSessionCommitter =
    dependencies.commitAuthenticatedSession ??
    (async () => {
      throw new Error("Device session commit is unavailable");
    });
  const pinLocalUserIdentity =
    dependencies.pinLocalUserIdentity ??
    (async () => {
      throw new Error("Trusted user identity pinning is unavailable");
    });
  const sharedDeviceDeps = {
    api: dependencies.api,
    commitAuthenticatedSession,
    database: dependencies.database,
    identity: dependencies.identity,
    identityTrustDomain: dependencies.identityTrustDomain,
    onUserEncryptionKeysChanged: dependencies.onUserEncryptionKeysChanged,
    pinLocalUserIdentity,
    reportSecurityIncident: dependencies.reportSecurityIncident,
    session: dependencies.session,
  };
  const initiator = createDevicePairingInitiator(sharedDeviceDeps);
  return {
    approvePairing: (candidate, options) =>
      report(() => approveDevicePairing(input(), candidate, options)),
    cancelPairing: initiator.cancelPairing,
    finishPairing: initiator.finishPairing,
    inspectPairing: (rawToken) =>
      report(() => inspectDevicePairing(input(), rawToken)),
    list: () => report(() => listUserDevices(input())),
    pollPairing: initiator.pollPairing,
    recoverWithSeedPhrase: (seedPhrase, options) =>
      recoverUserDeviceWithSeedPhrase(
        {
          ...sharedDeviceDeps,
          onOtherDeviceRemoved: dependencies.onOtherDeviceRemoved,
        },
        seedPhrase,
        options,
      ),
    remove: (deviceId) =>
      runRemoveDeviceOperation(dependencies, report, input, deviceId),
    rename: (deviceId, label) =>
      report(() => renameUserDevice(input(), deviceId, label)),
    startPairing: initiator.startPairing,
  };
}

export { InstallDeviceKeyHolder } from "./installDeviceKeyHolder";
export { retryInstallEnrollment } from "./retryInstallEnrollment";
export type {
  ApproveDevicePairingOutcome,
  DeviceEncryptionKeyScope,
  DevicePairingCandidate,
  FinishDevicePairingOptions,
  FinishDevicePairingOutcome,
  InspectDevicePairingOutcome,
  PollDevicePairingOutcome,
  RecoverWithSeedPhraseOptions,
  RecoverWithSeedPhraseOutcome,
  RemoveUserDeviceOutcome,
  RenameUserDeviceOutcome,
  StartDevicePairingOutcome,
  StartedDevicePairing,
  UserDeviceSummary,
};
