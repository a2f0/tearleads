import type { ApiClient } from "@tearleads/api-client";
import type { UserDeviceDescriptor } from "@tearleads/crypto";
import {
  runWithSecurityIncidentReporting,
  type SecurityIncidentReporter,
} from "../../data/shared/securityIncidents";
import { deriveUserEncryptionSecretKeys } from "../../data/shared/unwrapSecretKeys";
import { isSameReadyDatabase } from "../../data/sqlite/availability/databaseUnavailable";
import type { LocalUserIdentityCandidate } from "../../data/trustedUserIdentity";
import type { Identity } from "../identity";
import type { Database } from "../runtime/database";
import {
  type UpdateUserDeviceDescriptorOutcome,
  updateUserDeviceDescriptor,
} from "./deviceDescriptorUpdate";
import {
  listUserDevices,
  type RemoveUserDeviceOutcome,
  removeUserDevice,
  type UserDeviceSummary,
} from "./deviceManagement";
import {
  type ApproveDevicePairingOptions,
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
  StartDevicePairingOptions,
  StartDevicePairingOutcome,
  StartedDevicePairing,
} from "./devicePairingTypes";
import {
  type RecoverWithSeedPhraseOptions,
  type RecoverWithSeedPhraseOutcome,
  recoverUserDeviceWithSeedPhrase,
} from "./deviceRecovery";
import { type RenameUserDeviceOutcome, renameUserDevice } from "./deviceRename";
import {
  createInstallDeviceHooks,
  type InstallDeviceDependencies,
} from "./installDeviceHooks";
import type { DeviceEncryptionKeyScope } from "./installDeviceState";
import { sessionLifetime } from "./sessionLifetime";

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
   * Corrects an active device's platform and operating system (or clears
   * them when null), sealed like its label. Any active device may rewrite
   * another's; it is a claim, not an attestation.
   */
  updateDescriptor(
    deviceId: string,
    descriptor: UserDeviceDescriptor | null,
  ): Promise<UpdateUserDeviceDescriptorOutcome>;
  /**
   * Approving device: parses a scanned or pasted pairing token, fetches the
   * pending rendezvous, and verifies the new device's self-signature and
   * out-of-band commitment.
   */
  inspectPairing(rawToken: string): Promise<InspectDevicePairingOutcome>;
  /**
   * Approving device: commits the verified candidate device onto the user's
   * device chain, with the label and descriptor the user confirmed sealed into
   * its entry, and completes the rendezvous with an HMAC-authenticated root
   * identity payload.
   */
  approvePairing(
    candidate: DevicePairingCandidate,
    options?: ApproveDevicePairingOptions,
  ): Promise<ApproveDevicePairingOutcome>;
  /**
   * New device: generates fresh device keys inside the SDK, opens a pairing
   * rendezvous carrying its sealed descriptor, and returns the public QR token
   * and SAS code.
   */
  startPairing(
    options?: StartDevicePairingOptions,
  ): Promise<StartDevicePairingOutcome>;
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
  "database" | "identityTrustDomain" | "session"
> & {
  readonly api: ApiClient;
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
      isSameReadyDatabase(database, execSql) &&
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
    updateDescriptor: (deviceId, descriptor) =>
      report(() => updateUserDeviceDescriptor(input(), deviceId, descriptor)),
  };
}

export { enrolledInstallDeviceKey } from "./installDeviceHooks";
export { InstallDeviceKeyHolder } from "./installDeviceKeyHolder";
export { retryInstallEnrollment } from "./retryInstallEnrollment";
export type {
  ApproveDevicePairingOptions,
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
  StartDevicePairingOptions,
  StartDevicePairingOutcome,
  StartedDevicePairing,
  UpdateUserDeviceDescriptorOutcome,
  UserDeviceSummary,
};
export { createInstallDeviceHooks };
