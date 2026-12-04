import type { ApiClient } from "@tearleads/api-client";
import {
  authorUserDeviceState,
  createUserKeyEpochSecret,
  generateIdentityKeyPairsFromSeedPhrase,
  generateUserDeviceKeys,
  KeyingVerificationError,
  recoverUserKeyEpochSecrets,
  toFingerprint,
  type UserDeviceChainProgress,
  type UserDeviceKeys,
  userDeviceStateCheckpoint,
  validateIdentitySeedPhrase,
} from "@tearleads/crypto";
import {
  runWithSecurityIncidentReporting,
  type SecurityIncidentReporter,
} from "../../data/shared/securityIncidents";
import {
  type LocalUserIdentityCandidate,
  markPendingPersonalOrgRotation,
} from "../../data/trustedUserIdentity";
import type { Identity } from "../identity";
import type { Database } from "../runtime/database";
import {
  commitDeviceBackedIdentitySession,
  persistEnrolledDeviceIdentity,
  readChain,
  readVerifiedHead,
  revokeSessionBestEffort,
  Unavailable,
} from "./deviceChainRead";
import type { Deadlined } from "./deviceEnrollment";
import { MAX_ATTEMPTS } from "./deviceManagement";
import type { DevicePairingSessionCommitter } from "./devicePairingTypes";
import { normalizeDeviceLabel } from "./deviceRename";
import type { DeviceEncryptionKeyScope } from "./installDeviceState";
import type { Session, SessionTwoFactorCode } from "./sessionTypes";

const RECOVERY_TIMEOUT_MS = 30_000;

export interface RecoverWithSeedPhraseOptions {
  readonly label?: string | null | undefined;
  readonly removeOtherDevices?: boolean | undefined;
  readonly twoFactor?: SessionTwoFactorCode | undefined;
}

export type RecoverWithSeedPhraseOutcome =
  | {
      readonly status: "recovered";
      readonly deviceId: string;
      readonly userId: string;
      readonly signingFingerprint: string;
      readonly removedDeviceCount: number;
      readonly personalOrgRotated?: boolean | undefined;
    }
  | { readonly status: "invalid_seed_phrase" }
  | { readonly status: "unavailable"; readonly reason: string };

export interface DeviceRecoveryDependencies {
  readonly api: ApiClient;
  readonly commitAuthenticatedSession: DevicePairingSessionCommitter;
  readonly database: Pick<Database, "execSql" | "id" | "status">;
  readonly identity: Pick<Identity, "snapshot"> &
    Partial<
      Pick<Identity, "destroy" | "setDeviceBackedIdentity" | "setKeyPairs">
    >;
  readonly identityTrustDomain: string | null;
  readonly onOtherDeviceRemoved?:
    | ((input: {
        readonly execSql: Database["execSql"];
        readonly stillCurrent: () => boolean;
        readonly targetKeyEpoch: number;
        readonly userId: string | null;
      }) => Promise<{ readonly rotated: boolean }>)
    | undefined;
  readonly onUserEncryptionKeysChanged?:
    | ((
        scope: DeviceEncryptionKeyScope,
        secretKeys: readonly Uint8Array[],
      ) => void)
    | undefined;
  readonly pinLocalUserIdentity: (
    userId: string,
    candidate: LocalUserIdentityCandidate,
    assertCurrent?: () => void,
  ) => Promise<void>;
  readonly reportSecurityIncident: SecurityIncidentReporter;
  readonly session: () => Session;
}

interface EnrollRecoveredDeviceInput {
  readonly api: ApiClient;
  readonly execSql: NonNullable<Database["execSql"]>;
  readonly identityTrustDomain: string;
  readonly label: string | null;
  readonly newDevice: UserDeviceKeys;
  readonly removeOtherDevices: boolean;
  readonly rootRecoveryKeyPair: {
    readonly publicKey: Uint8Array;
    readonly secretKey: Uint8Array;
  };
  readonly rootSigningKeyPair: {
    readonly signingPrivateKey: Uint8Array;
    readonly signingPublicKey: Uint8Array;
  };
  readonly userId: string;
}

interface EnrolledRecoveredDevice {
  readonly keyEpochSecrets: readonly Uint8Array[];
  readonly progress: UserDeviceChainProgress;
  readonly removedDeviceCount: number;
}

function selectNextRecoveryEpochSecrets(
  priorSecrets: readonly Uint8Array[],
  removeCount: number,
): readonly Uint8Array[] {
  if (priorSecrets.length === 0) return [createUserKeyEpochSecret()];
  return removeCount > 0
    ? [...priorSecrets, createUserKeyEpochSecret()]
    : priorSecrets;
}

async function attemptEnrollRecoveredDevice(
  input: EnrollRecoveredDeviceInput,
  deadlinedInput: Deadlined,
  identity: {
    readonly rootRecoveryPublicKey: Uint8Array;
    readonly rootSigningPublicKey: Uint8Array;
    readonly userId: string;
  },
): Promise<EnrolledRecoveredDevice | null> {
  const progress = await readChain(deadlinedInput, identity);
  const head = progress
    ? await readVerifiedHead(deadlinedInput, progress)
    : null;
  if (progress && !head) return null;
  const priorSecrets = head
    ? await recoverUserKeyEpochSecrets({
        deviceId: null,
        secretKey: input.rootRecoveryKeyPair.secretKey,
        verified: head,
      })
    : [];
  const removeDeviceIds =
    input.removeOtherDevices && progress
      ? progress.devices
          .filter((device) => device.removedVersion === null)
          .map((device) => device.deviceId)
      : [];
  const keyEpochSecrets = selectNextRecoveryEpochSecrets(
    priorSecrets,
    removeDeviceIds.length,
  );
  const authored = await authorUserDeviceState({
    addDevices: [
      {
        deviceId: input.newDevice.deviceId,
        encapsulationPublicKey: input.newDevice.encapsulationKeyPair.publicKey,
        label: input.label,
        signingPublicKey: input.newDevice.signingKeyPair.signingPublicKey,
      },
    ],
    identity,
    keyEpochSecrets,
    progress,
    removeDeviceIds,
    signedAt: new Date().toISOString(),
    signer: {
      kind: "root",
      signingPrivateKey: input.rootSigningKeyPair.signingPrivateKey,
    },
  });
  if (removeDeviceIds.length > 0) {
    await markPendingPersonalOrgRotation(
      input.execSql,
      { identityTrustDomain: input.identityTrustDomain, userId: input.userId },
      authored.bundle.link.state.keyEpoch,
    );
  }
  const result = await input.api.commitUserDeviceStateResult(
    authored.bundle,
    deadlinedInput.request,
  );
  if (!result.ok) {
    if (result.status === 409) return null;
    throw new Unavailable(result.message);
  }
  const committed = userDeviceStateCheckpoint(authored.progress);
  if (
    result.data.head.userId !== committed.userId ||
    result.data.head.version !== committed.version ||
    result.data.head.stateHash !== committed.stateHash
  ) {
    throw new Unavailable("the server reported a head it was not sent");
  }
  return {
    keyEpochSecrets,
    progress: authored.progress,
    removedDeviceCount: removeDeviceIds.length,
  };
}

async function enrollRecoveredDeviceOnChain(
  input: EnrollRecoveredDeviceInput,
): Promise<EnrolledRecoveredDevice> {
  const signal = AbortSignal.timeout(RECOVERY_TIMEOUT_MS);
  const deadlinedInput: Deadlined = {
    api: input.api,
    execSql: input.execSql,
    identityTrustDomain: input.identityTrustDomain,
    isCurrent: () => !signal.aborted,
    request: { reportErrors: false, signal },
    rootRecoveryKeyPair: input.rootRecoveryKeyPair,
    rootSigningKeyPair: input.rootSigningKeyPair,
    userId: input.userId,
  };
  const identity = {
    rootRecoveryPublicKey: input.rootRecoveryKeyPair.publicKey,
    rootSigningPublicKey: input.rootSigningKeyPair.signingPublicKey,
    userId: input.userId,
  };
  for (let tries = 0; tries < MAX_ATTEMPTS; tries += 1) {
    const enrolled = await attemptEnrollRecoveredDevice(
      input,
      deadlinedInput,
      identity,
    );
    if (enrolled) return enrolled;
  }
  throw new Unavailable("the device chain kept changing during recovery");
}

async function commitRecoveredDeviceSession(input: {
  readonly checkpoint: ReturnType<typeof userDeviceStateCheckpoint>;
  readonly dependencies: DeviceRecoveryDependencies;
  readonly enrolled: {
    readonly keyEpochSecrets: readonly Uint8Array[];
    readonly progress: UserDeviceChainProgress;
    readonly removedDeviceCount: number;
  };
  readonly execSql: NonNullable<Database["execSql"]>;
  readonly newDevice: UserDeviceKeys;
  readonly onSessionCommitted: () => void;
  readonly rootAuth: {
    readonly twoFactorDeviceToken?: string | undefined;
    readonly userId: string;
  };
  readonly rootFingerprint: string;
  readonly rootRecoveryPublicKey: Uint8Array;
  readonly rootSigningPublicKey: Uint8Array;
}): Promise<RecoverWithSeedPhraseOutcome> {
  const { dependencies, enrolled, execSql, newDevice, rootAuth } = input;
  const deviceFingerprint = await toFingerprint(
    newDevice.signingKeyPair.signingPublicKey,
  );
  const deviceAuth = await dependencies.api.authenticate(
    deviceFingerprint,
    newDevice.signingKeyPair.signingPrivateKey,
    rootAuth.twoFactorDeviceToken
      ? { twoFactorDeviceToken: rootAuth.twoFactorDeviceToken }
      : {},
  );
  if (!deviceAuth || deviceAuth.userId !== rootAuth.userId) {
    if (deviceAuth) {
      await revokeSessionBestEffort(dependencies.api, deviceAuth.token);
    }
    return {
      reason: "Recovered device sign-in was rejected",
      status: "unavailable",
    };
  }
  let sessionCommitted = false;
  try {
    await commitDeviceBackedIdentitySession({
      auth: deviceAuth,
      checkpoint: input.checkpoint,
      commitAuthenticatedSession: dependencies.commitAuthenticatedSession,
      databaseId: dependencies.database.id,
      deviceFingerprint,
      deviceKeys: newDevice,
      identity: dependencies.identity,
      keyEpochSecrets: enrolled.keyEpochSecrets,
      onCommitted: () => {
        sessionCommitted = true;
        input.onSessionCommitted();
      },
      onUserEncryptionKeysChanged: dependencies.onUserEncryptionKeysChanged,
      rootFingerprint: input.rootFingerprint,
      rootRecoveryPublicKey: input.rootRecoveryPublicKey,
      rootSigningPublicKey: input.rootSigningPublicKey,
      unavailableReason: "Identity does not support device-backed recovery",
    });
  } catch (error) {
    if (!sessionCommitted) {
      await revokeSessionBestEffort(dependencies.api, deviceAuth.token);
    }
    throw error;
  }
  let personalOrgRotated: boolean | undefined;
  if (enrolled.removedDeviceCount > 0 && dependencies.onOtherDeviceRemoved) {
    const signedIn = dependencies.session().captureSignIn();
    const rotation = await dependencies.onOtherDeviceRemoved({
      execSql,
      stillCurrent: signedIn,
      targetKeyEpoch: enrolled.progress.head.keyEpoch,
      userId: deviceAuth.userId,
    });
    personalOrgRotated = rotation.rotated;
  }
  return {
    deviceId: newDevice.deviceId,
    ...(personalOrgRotated !== undefined ? { personalOrgRotated } : {}),
    removedDeviceCount: enrolled.removedDeviceCount,
    signingFingerprint: input.rootFingerprint,
    status: "recovered",
    userId: deviceAuth.userId,
  };
}

async function executeRecoveryWithDerivedKeys(input: {
  readonly dependencies: DeviceRecoveryDependencies;
  readonly derived: Awaited<
    ReturnType<typeof generateIdentityKeyPairsFromSeedPhrase>
  >;
  readonly execSql: NonNullable<Database["execSql"]>;
  readonly identityTrustDomain: string;
  readonly normalizedLabel: string | null;
  readonly options?: RecoverWithSeedPhraseOptions | undefined;
  readonly rootFingerprint: string;
  readonly rootRecoveryPublicKey: Uint8Array;
  readonly rootSigningPublicKey: Uint8Array;
}): Promise<RecoverWithSeedPhraseOutcome> {
  const {
    dependencies,
    derived,
    execSql,
    identityTrustDomain,
    rootFingerprint,
    rootRecoveryPublicKey,
    rootSigningPublicKey,
  } = input;
  const previousAuthToken = dependencies.session().authToken;
  let rootAuthToken: string | null = null;
  let committed = false;

  try {
    const rootAuth = await dependencies.api.authenticate(
      rootFingerprint,
      derived.signingKeyPair.signingPrivateKey,
      input.options?.twoFactor
        ? { twoFactor: { ...input.options.twoFactor } }
        : {},
    );
    if (!rootAuth) {
      return {
        reason: "Recovery authentication was rejected",
        status: "unavailable",
      };
    }
    rootAuthToken = rootAuth.token;
    dependencies.api.setAuthToken(rootAuth.token);

    const newDevice = generateUserDeviceKeys();
    const enrolled = await enrollRecoveredDeviceOnChain({
      api: dependencies.api,
      execSql,
      identityTrustDomain,
      label: input.normalizedLabel,
      newDevice,
      removeOtherDevices: input.options?.removeOtherDevices ?? false,
      rootRecoveryKeyPair: derived.encapsulationKeyPair,
      rootSigningKeyPair: derived.signingKeyPair,
      userId: rootAuth.userId,
    });
    const checkpoint = await persistEnrolledDeviceIdentity({
      database: dependencies.database,
      deviceKeys: newDevice,
      execSql,
      identityTrustDomain,
      keyEpochSecrets: enrolled.keyEpochSecrets,
      pinLocalUserIdentity: dependencies.pinLocalUserIdentity,
      progress: enrolled.progress,
      rootFingerprint,
      rootRecoveryPublicKey,
      rootSigningPublicKey,
      userId: rootAuth.userId,
    });
    const outcome = await commitRecoveredDeviceSession({
      checkpoint,
      dependencies,
      enrolled,
      execSql,
      newDevice,
      onSessionCommitted: () => {
        committed = true;
      },
      rootAuth,
      rootFingerprint,
      rootRecoveryPublicKey,
      rootSigningPublicKey,
    });
    if (committed) {
      await revokeSessionBestEffort(dependencies.api, rootAuth.token);
      rootAuthToken = null;
    }
    return outcome;
  } catch (error) {
    if (!committed) dependencies.api.setAuthToken(previousAuthToken);
    if (rootAuthToken) {
      await revokeSessionBestEffort(dependencies.api, rootAuthToken);
    }
    if (error instanceof KeyingVerificationError) throw error;
    if (error instanceof Unavailable) {
      return { reason: error.message, status: "unavailable" };
    }
    throw error;
  }
}

async function runSeedPhraseRecovery(
  dependencies: DeviceRecoveryDependencies,
  seedPhrase: string,
  options?: RecoverWithSeedPhraseOptions,
): Promise<RecoverWithSeedPhraseOutcome> {
  if (!validateIdentitySeedPhrase(seedPhrase)) {
    return { status: "invalid_seed_phrase" };
  }
  const execSql = dependencies.database.execSql;
  const identityTrustDomain = dependencies.identityTrustDomain;
  if (
    dependencies.database.status !== "ready" ||
    !execSql ||
    !identityTrustDomain
  ) {
    return {
      reason: "Local database must be ready to recover an identity",
      status: "unavailable",
    };
  }
  const normalizedLabel = normalizeDeviceLabel(options?.label);
  const derived = await generateIdentityKeyPairsFromSeedPhrase(seedPhrase);
  try {
    const rootSigningPublicKey = new Uint8Array(
      derived.signingKeyPair.signingPublicKey,
    );
    const rootRecoveryPublicKey = new Uint8Array(
      derived.encapsulationKeyPair.publicKey,
    );
    const rootFingerprint = await toFingerprint(rootSigningPublicKey);
    const currentFingerprint =
      dependencies.identity.snapshot.signingFingerprint;
    if (currentFingerprint !== null && currentFingerprint !== rootFingerprint) {
      return {
        reason:
          "Clear or switch away from the active identity before recovering another account",
        status: "unavailable",
      };
    }
    return await executeRecoveryWithDerivedKeys({
      dependencies,
      derived,
      execSql,
      identityTrustDomain,
      normalizedLabel,
      options,
      rootFingerprint,
      rootRecoveryPublicKey,
      rootSigningPublicKey,
    });
  } finally {
    // Root private keys are always wiped after recovery, regardless of outcome.
    derived.signingKeyPair.signingPrivateKey.fill(0);
    derived.encapsulationKeyPair.secretKey.fill(0);
  }
}

export function recoverUserDeviceWithSeedPhrase(
  dependencies: DeviceRecoveryDependencies,
  seedPhrase: string,
  options?: RecoverWithSeedPhraseOptions,
): Promise<RecoverWithSeedPhraseOutcome> {
  return runWithSecurityIncidentReporting(
    dependencies.reportSecurityIncident,
    {
      objectId: dependencies.session().userId ?? "",
      objectKind: "user",
      operation: "user.devices.recover",
      organizationId: dependencies.session().organizationId,
    },
    () => runSeedPhraseRecovery(dependencies, seedPhrase, options),
  );
}
