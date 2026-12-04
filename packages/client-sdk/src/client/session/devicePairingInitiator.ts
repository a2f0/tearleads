import type { ApiClient } from "@tearleads/api-client";
import {
  computeDevicePairingCommitment,
  createDevicePairingNonceHex,
  deviceSignerName,
  formatDevicePairingSasCode,
  formatDevicePairingToken,
  generateUserDeviceKeys,
  KeyingVerificationError,
  recoverUserKeyEpochSecrets,
  signDevicePairingRequest,
  toFingerprint,
  type UserDeviceChainProgress,
  type UserDeviceKeys,
  verifyDevicePairingApprovalTag,
} from "@tearleads/crypto";
import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import {
  runWithSecurityIncidentReporting,
  type SecurityIncidentReporter,
} from "../../data/shared/securityIncidents";
import { deriveUserEncryptionSecretKeys } from "../../data/shared/unwrapSecretKeys";
import type { LocalUserIdentityCandidate } from "../../data/trustedUserIdentity";
import type { Identity } from "../identity";
import type { Database } from "../runtime/database";
import {
  persistEnrolledDeviceIdentity,
  readChain,
  readVerifiedHead,
  revokeSessionBestEffort,
  Unavailable,
} from "./deviceChainRead";
import type { Deadlined } from "./deviceEnrollment";
import type {
  DevicePairingSessionCommitter,
  FinishDevicePairingOptions,
  FinishDevicePairingOutcome,
  PollDevicePairingOutcome,
  StartDevicePairingOutcome,
} from "./devicePairingTypes";
import type { DeviceEncryptionKeyScope } from "./installDeviceState";
import type { Session } from "./sessionTypes";

const PAIRING_TIMEOUT_MS = 30_000;
const MAX_FINISH_ATTEMPTS = 3;

interface ApprovedPairingPayload {
  readonly headStateHash: string;
  readonly rootRecoveryPublicKey: Uint8Array;
  readonly rootSigningFingerprint: string;
  readonly rootSigningPublicKey: Uint8Array;
  readonly userId: string;
}

interface InternalPairingSession {
  readonly deviceKeys: UserDeviceKeys;
  readonly expiresAt: string;
  readonly pairingId: string;
  readonly pairingNonceHex: string;
  readonly statusToken: string;
  approved: ApprovedPairingPayload | null;
}

export interface DevicePairingInitiatorDependencies {
  readonly api: ApiClient;
  readonly commitAuthenticatedSession: DevicePairingSessionCommitter;
  readonly database: Pick<Database, "execSql" | "id" | "status">;
  readonly identity: Pick<Identity, "snapshot"> &
    Partial<Pick<Identity, "setDeviceBackedIdentity">>;
  readonly identityTrustDomain: string | null;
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

function pruneExpiredSessions(
  sessions: Map<string, InternalPairingSession>,
): void {
  const now = Date.now();
  for (const [pairingId, entry] of sessions) {
    const expiresAtMs = Date.parse(entry.expiresAt);
    if (!Number.isFinite(expiresAtMs) || expiresAtMs <= now) {
      sessions.delete(pairingId);
    }
  }
}

function assertDeviceActiveInVerifiedChain(
  progress: UserDeviceChainProgress,
  deviceKeys: UserDeviceKeys,
  expectedHeadStateHash: string,
): void {
  if (!progress.stateHashes.includes(expectedHeadStateHash)) {
    throw new KeyingVerificationError(
      "hash_mismatch",
      "The approved pairing state hash is absent from the verified device chain",
    );
  }
  const ownDevice = progress.devices.find(
    (device) =>
      device.deviceId === deviceKeys.deviceId && device.removedVersion === null,
  );
  if (
    !ownDevice ||
    ownDevice.signingPublicKey !==
      bytesToBase64(deviceKeys.signingKeyPair.signingPublicKey) ||
    ownDevice.encapsulationPublicKey !==
      bytesToBase64(deviceKeys.encapsulationKeyPair.publicKey)
  ) {
    throw new KeyingVerificationError(
      "signer_mismatch",
      "This device's keys are not active in the verified device chain",
    );
  }
}

async function readAndUnwrapPairedChain(input: {
  readonly api: ApiClient;
  readonly approved: ApprovedPairingPayload;
  readonly deviceKeys: UserDeviceKeys;
  readonly execSql: NonNullable<Database["execSql"]>;
  readonly identityTrustDomain: string;
}): Promise<{
  readonly keyEpochSecrets: readonly Uint8Array[];
  readonly progress: UserDeviceChainProgress;
}> {
  const signal = AbortSignal.timeout(PAIRING_TIMEOUT_MS);
  const deadlinedInput: Deadlined = {
    api: input.api,
    execSql: input.execSql,
    identityTrustDomain: input.identityTrustDomain,
    isCurrent: () => !signal.aborted,
    request: { reportErrors: false, signal },
    rootIdentity: {
      rootRecoveryPublicKey: input.approved.rootRecoveryPublicKey,
      rootSigningPublicKey: input.approved.rootSigningPublicKey,
    },
    userId: input.approved.userId,
  };
  const identity = {
    rootRecoveryPublicKey: input.approved.rootRecoveryPublicKey,
    rootSigningPublicKey: input.approved.rootSigningPublicKey,
    userId: input.approved.userId,
  };
  for (let tries = 0; tries < MAX_FINISH_ATTEMPTS; tries += 1) {
    const progress = await readChain(deadlinedInput, identity);
    if (!progress) {
      throw new KeyingVerificationError(
        "rollback",
        "The server returned an empty device chain after pairing approval",
      );
    }
    assertDeviceActiveInVerifiedChain(
      progress,
      input.deviceKeys,
      input.approved.headStateHash,
    );
    const head = await readVerifiedHead(deadlinedInput, progress);
    if (!head) continue;
    const keyEpochSecrets = await recoverUserKeyEpochSecrets({
      deviceId: input.deviceKeys.deviceId,
      secretKey: input.deviceKeys.encapsulationKeyPair.secretKey,
      verified: head,
    });
    return { keyEpochSecrets, progress };
  }
  throw new Unavailable("the device chain kept changing during pairing");
}

async function startPairingSession(
  dependencies: DevicePairingInitiatorDependencies,
  sessions: Map<string, InternalPairingSession>,
): Promise<StartDevicePairingOutcome> {
  pruneExpiredSessions(sessions);
  const deviceKeys = generateUserDeviceKeys();
  const signingPublicKey = bytesToBase64(
    deviceKeys.signingKeyPair.signingPublicKey,
  );
  const encapsulationPublicKey = bytesToBase64(
    deviceKeys.encapsulationKeyPair.publicKey,
  );
  const selfSignature = signDevicePairingRequest({
    deviceId: deviceKeys.deviceId,
    encapsulationPublicKey: deviceKeys.encapsulationKeyPair.publicKey,
    signingPrivateKey: deviceKeys.signingKeyPair.signingPrivateKey,
    signingPublicKey: deviceKeys.signingKeyPair.signingPublicKey,
  });
  const created = await dependencies.api.createDevicePairingResult(
    {
      deviceId: deviceKeys.deviceId,
      encapsulationPublicKey,
      selfSignature,
      signingPublicKey,
    },
    { reportErrors: false },
  );
  if (!created.ok) {
    return { reason: created.message, status: "unavailable" };
  }
  const pairingNonceHex = createDevicePairingNonceHex();
  const commitmentHex = computeDevicePairingCommitment({
    deviceId: deviceKeys.deviceId,
    encapsulationPublicKey,
    pairingId: created.data.pairingId,
    signingPublicKey,
  });
  const sasCode = formatDevicePairingSasCode(commitmentHex);
  const token = formatDevicePairingToken({
    commitmentHex,
    pairingId: created.data.pairingId,
    pairingNonceHex,
    version: 1,
  });
  sessions.set(created.data.pairingId, {
    approved: null,
    deviceKeys,
    expiresAt: created.data.expiresAt,
    pairingId: created.data.pairingId,
    pairingNonceHex,
    statusToken: created.data.statusToken,
  });
  return {
    pairing: {
      expiresAt: created.data.expiresAt,
      pairingId: created.data.pairingId,
      sasCode,
      token,
    },
    status: "started",
  };
}

async function pollPairingSession(
  dependencies: DevicePairingInitiatorDependencies,
  sessions: Map<string, InternalPairingSession>,
  pairingId: string,
): Promise<PollDevicePairingOutcome> {
  const entry = sessions.get(pairingId);
  if (!entry) return { status: "expired" };
  if (entry.approved) {
    return {
      signingFingerprint: entry.approved.rootSigningFingerprint,
      status: "approved",
      userId: entry.approved.userId,
    };
  }
  const result = await dependencies.api.getDevicePairingStatusResult(
    pairingId,
    entry.statusToken,
    { reportErrors: false },
  );
  if (!result.ok) {
    if (result.status === 404) {
      sessions.delete(pairingId);
      return { status: "expired" };
    }
    return { reason: result.message, status: "unavailable" };
  }
  if (result.data.status === "pending") {
    return { expiresAt: result.data.expiresAt, status: "pending" };
  }
  const completed = result.data;
  const tagValid = verifyDevicePairingApprovalTag({
    approvalTag: completed.approvalTag,
    headStateHash: completed.headStateHash,
    pairingId,
    pairingNonceHex: entry.pairingNonceHex,
    rootRecoveryPublicKey: completed.rootRecoveryPublicKey,
    rootSigningPublicKey: completed.rootSigningPublicKey,
    userId: completed.userId,
  });
  if (!tagValid) {
    throw new KeyingVerificationError(
      "signature_mismatch",
      "Device pairing approval tag does not match this pairing nonce",
    );
  }
  const rootSigningPublicKey = base64ToBytes(completed.rootSigningPublicKey);
  const rootRecoveryPublicKey = base64ToBytes(completed.rootRecoveryPublicKey);
  const rootSigningFingerprint = await toFingerprint(rootSigningPublicKey);
  entry.approved = {
    headStateHash: completed.headStateHash,
    rootRecoveryPublicKey,
    rootSigningFingerprint,
    rootSigningPublicKey,
    userId: completed.userId,
  };
  return {
    signingFingerprint: rootSigningFingerprint,
    status: "approved",
    userId: completed.userId,
  };
}

async function persistAndCommitPairedDevice(input: {
  readonly approved: ApprovedPairingPayload;
  readonly auth: Parameters<DevicePairingSessionCommitter>[0]["authentication"];
  readonly dependencies: DevicePairingInitiatorDependencies;
  readonly deviceFingerprint: string;
  readonly entry: InternalPairingSession;
  readonly execSql: NonNullable<Database["execSql"]>;
  readonly identityTrustDomain: string;
}): Promise<void> {
  const { approved, auth, dependencies, entry, execSql, identityTrustDomain } =
    input;
  const { keyEpochSecrets, progress } = await readAndUnwrapPairedChain({
    api: dependencies.api,
    approved,
    deviceKeys: entry.deviceKeys,
    execSql,
    identityTrustDomain,
  });
  const checkpoint = await persistEnrolledDeviceIdentity({
    database: dependencies.database,
    deviceKeys: entry.deviceKeys,
    execSql,
    identityTrustDomain,
    keyEpochSecrets,
    pinLocalUserIdentity: dependencies.pinLocalUserIdentity,
    progress,
    rootFingerprint: approved.rootSigningFingerprint,
    rootRecoveryPublicKey: approved.rootRecoveryPublicKey,
    rootSigningPublicKey: approved.rootSigningPublicKey,
    userId: approved.userId,
  });
  if (!dependencies.identity.setDeviceBackedIdentity) {
    throw new Unavailable("Identity does not support device-backed pairing");
  }
  await dependencies.identity.setDeviceBackedIdentity({
    encapsulationPublicKey: approved.rootRecoveryPublicKey,
    signingFingerprint: approved.rootSigningFingerprint,
    signingPublicKey: approved.rootSigningPublicKey,
  });
  await dependencies.commitAuthenticatedSession({
    authentication: auth,
    deviceKey: {
      deviceName: deviceSignerName({
        deviceId: entry.deviceKeys.deviceId,
        stateHash: checkpoint.stateHash,
      }),
      fingerprint: input.deviceFingerprint,
      privateKey: entry.deviceKeys.signingKeyPair.signingPrivateKey,
      publicKey: entry.deviceKeys.signingKeyPair.signingPublicKey,
    },
    rootFingerprint: approved.rootSigningFingerprint,
  });
  dependencies.onUserEncryptionKeysChanged?.(
    {
      databaseId: dependencies.database.id,
      rootFingerprint: approved.rootSigningFingerprint,
      userId: approved.userId,
    },
    deriveUserEncryptionSecretKeys(keyEpochSecrets),
  );
}

async function finishPairingSession(
  dependencies: DevicePairingInitiatorDependencies,
  sessions: Map<string, InternalPairingSession>,
  pairingId: string,
  options?: FinishDevicePairingOptions,
): Promise<FinishDevicePairingOutcome> {
  const entry = sessions.get(pairingId);
  const approved = entry?.approved ?? null;
  if (!entry || !approved) {
    return {
      reason: "Pairing is not approved or has expired",
      status: "unavailable",
    };
  }
  const execSql = dependencies.database.execSql;
  const identityTrustDomain = dependencies.identityTrustDomain;
  if (
    dependencies.database.status !== "ready" ||
    !execSql ||
    !identityTrustDomain
  ) {
    return {
      reason: "Local database must be ready to complete device pairing",
      status: "unavailable",
    };
  }

  const deviceFingerprint = await toFingerprint(
    entry.deviceKeys.signingKeyPair.signingPublicKey,
  );
  const auth = await dependencies.api.authenticate(
    deviceFingerprint,
    entry.deviceKeys.signingKeyPair.signingPrivateKey,
    options?.twoFactor ? { twoFactor: { ...options.twoFactor } } : {},
  );
  if (!auth) {
    return {
      reason: "New device authentication was rejected",
      status: "unavailable",
    };
  }
  if (auth.userId !== approved.userId) {
    await revokeSessionBestEffort(dependencies.api, auth.token);
    throw new KeyingVerificationError(
      "signer_mismatch",
      "Authenticated user does not match approved pairing user",
    );
  }

  const previousAuthToken = dependencies.session().authToken;
  let committed = false;
  dependencies.api.setAuthToken(auth.token);
  try {
    await persistAndCommitPairedDevice({
      approved,
      auth,
      dependencies,
      deviceFingerprint,
      entry,
      execSql,
      identityTrustDomain,
    });
    committed = true;
    sessions.delete(pairingId);
    void dependencies.api
      .cancelDevicePairingResult(pairingId, entry.statusToken, {
        reportErrors: false,
      })
      .catch(() => undefined);
    return {
      deviceId: entry.deviceKeys.deviceId,
      signingFingerprint: approved.rootSigningFingerprint,
      status: "paired",
      userId: approved.userId,
    };
  } catch (error) {
    if (!committed) {
      dependencies.api.setAuthToken(previousAuthToken);
      await revokeSessionBestEffort(dependencies.api, auth.token);
    }
    if (error instanceof Unavailable) {
      return { reason: error.message, status: "unavailable" };
    }
    throw error;
  }
}

export function createDevicePairingInitiator(
  dependencies: DevicePairingInitiatorDependencies,
) {
  const sessions = new Map<string, InternalPairingSession>();
  const report = <T>(
    operation: string,
    objectId: string,
    work: () => Promise<T>,
  ) =>
    runWithSecurityIncidentReporting(
      dependencies.reportSecurityIncident,
      {
        objectId,
        objectKind: "user",
        operation,
        organizationId: dependencies.session().organizationId,
      },
      work,
    );
  return {
    async cancelPairing(pairingId: string): Promise<void> {
      const entry = sessions.get(pairingId);
      sessions.delete(pairingId);
      if (!entry) return;
      await dependencies.api
        .cancelDevicePairingResult(pairingId, entry.statusToken, {
          reportErrors: false,
        })
        .catch(() => undefined);
    },
    finishPairing: (pairingId: string, options?: FinishDevicePairingOptions) =>
      report("user.devices.pairing.finish", pairingId, () =>
        finishPairingSession(dependencies, sessions, pairingId, options),
      ),
    pollPairing: (pairingId: string) =>
      report("user.devices.pairing.poll", pairingId, () =>
        pollPairingSession(dependencies, sessions, pairingId),
      ),
    startPairing: () => startPairingSession(dependencies, sessions),
  };
}
