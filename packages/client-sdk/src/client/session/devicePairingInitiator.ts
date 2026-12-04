import type { ApiClient } from "@tearleads/api-client";
import {
  computeDevicePairingCommitment,
  createDevicePairingNonceHex,
  formatDevicePairingSasCode,
  formatDevicePairingToken,
  generateUserDeviceKeys,
  KeyingVerificationError,
  signDevicePairingRequest,
  toFingerprint,
  type UserDeviceKeys,
  userDeviceStateCheckpoint,
  verifyDevicePairingApprovalTag,
} from "@tearleads/crypto";
import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import {
  runWithSecurityIncidentReporting,
  type SecurityIncidentReporter,
} from "../../data/shared/securityIncidents";
import type { LocalUserIdentityCandidate } from "../../data/trustedUserIdentity";
import type { Identity } from "../identity";
import type { Database } from "../runtime/database";
import {
  assertLocalEnrollmentAvailable,
  commitDeviceBackedIdentitySession,
  persistEnrolledDeviceIdentity,
  readAndUnwrapPairedChain,
  revokeSessionBestEffort,
  Unavailable,
} from "./deviceChainRead";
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

type PairingSessionState =
  | { readonly status: "pending" }
  | {
      readonly approved: ApprovedPairingPayload;
      readonly status: "approved";
    }
  | {
      readonly approved: ApprovedPairingPayload;
      readonly cancelRequested: boolean;
      readonly status: "finishing";
    };

interface InternalPairingSession {
  readonly deviceKeys: UserDeviceKeys;
  readonly expiresAt: string;
  readonly pairingId: string;
  readonly pairingNonceHex: string;
  readonly statusToken: string;
  state: PairingSessionState;
}

export interface DevicePairingInitiatorDependencies {
  readonly api: ApiClient;
  readonly commitAuthenticatedSession: DevicePairingSessionCommitter;
  readonly database: Pick<Database, "execSql" | "id" | "status">;
  readonly identity: Pick<Identity, "snapshot"> &
    Partial<
      Pick<Identity, "destroy" | "setDeviceBackedIdentity" | "setKeyPairs">
    >;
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

function wipePairingSession(entry: InternalPairingSession): void {
  entry.deviceKeys.signingKeyPair.signingPrivateKey.fill(0);
  entry.deviceKeys.encapsulationKeyPair.secretKey.fill(0);
}

function pruneExpiredSessions(
  sessions: Map<string, InternalPairingSession>,
): void {
  const now = Date.now();
  for (const [pairingId, entry] of sessions) {
    if (entry.state.status === "finishing") continue;
    const expiresAtMs = Date.parse(entry.expiresAt);
    if (!Number.isFinite(expiresAtMs) || expiresAtMs <= now) {
      wipePairingSession(entry);
      sessions.delete(pairingId);
    }
  }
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
    deviceKeys,
    expiresAt: created.data.expiresAt,
    pairingId: created.data.pairingId,
    pairingNonceHex,
    state: { status: "pending" },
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
  if (entry.state.status !== "pending") {
    return {
      signingFingerprint: entry.state.approved.rootSigningFingerprint,
      status: "approved",
      userId: entry.state.approved.userId,
    };
  }
  const result = await dependencies.api.getDevicePairingStatusResult(
    pairingId,
    entry.statusToken,
    { reportErrors: false },
  );
  if (!result.ok) {
    if (result.status === 404) {
      wipePairingSession(entry);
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
  entry.state = {
    approved: {
      headStateHash: completed.headStateHash,
      rootRecoveryPublicKey,
      rootSigningFingerprint,
      rootSigningPublicKey,
      userId: completed.userId,
    },
    status: "approved",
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
    maxAttempts: MAX_FINISH_ATTEMPTS,
    timeoutMs: PAIRING_TIMEOUT_MS,
  });
  const liveFingerprint = dependencies.identity.snapshot.signingFingerprint;
  if (
    liveFingerprint !== null &&
    liveFingerprint !== approved.rootSigningFingerprint
  ) {
    throw new Unavailable(
      "Active identity changed while completing device pairing",
    );
  }
  const checkpoint = userDeviceStateCheckpoint(progress);
  await assertLocalEnrollmentAvailable({
    checkpoint,
    deviceId: entry.deviceKeys.deviceId,
    execSql,
    identityTrustDomain,
    userId: approved.userId,
  });
  await commitDeviceBackedIdentitySession({
    auth,
    checkpoint,
    commitAuthenticatedSession: dependencies.commitAuthenticatedSession,
    databaseId: dependencies.database.id,
    deviceFingerprint: input.deviceFingerprint,
    deviceKeys: entry.deviceKeys,
    identity: dependencies.identity,
    keyEpochSecrets,
    onUserEncryptionKeysChanged: dependencies.onUserEncryptionKeysChanged,
    persistEnrollment: async () => {
      await persistEnrolledDeviceIdentity({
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
    },
    rollbackSession: () => {
      dependencies.session().logout?.();
    },
    rootFingerprint: approved.rootSigningFingerprint,
    rootRecoveryPublicKey: approved.rootRecoveryPublicKey,
    rootSigningPublicKey: approved.rootSigningPublicKey,
    unavailableReason: "Identity does not support device-backed pairing",
  });
}

async function finishPairingSession(
  dependencies: DevicePairingInitiatorDependencies,
  sessions: Map<string, InternalPairingSession>,
  entry: InternalPairingSession,
  approved: ApprovedPairingPayload,
  options?: FinishDevicePairingOptions,
): Promise<FinishDevicePairingOutcome> {
  const { pairingId } = entry;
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
  const currentFingerprint = dependencies.identity.snapshot.signingFingerprint;
  if (
    currentFingerprint !== null &&
    currentFingerprint !== approved.rootSigningFingerprint
  ) {
    return {
      reason:
        "Clear or switch away from the active identity before pairing another account",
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
  const cancelSessionOnServer = (entry: InternalPairingSession) =>
    dependencies.api
      .cancelDevicePairingResult(entry.pairingId, entry.statusToken, {
        reportErrors: false,
      })
      .catch(() => undefined);
  return {
    async cancelPairing(pairingId: string): Promise<void> {
      const entry = sessions.get(pairingId);
      if (!entry) return;
      if (entry.state.status === "finishing") {
        entry.state = { ...entry.state, cancelRequested: true };
        return;
      }
      sessions.delete(pairingId);
      wipePairingSession(entry);
      await cancelSessionOnServer(entry);
    },
    finishPairing: async (
      pairingId: string,
      options?: FinishDevicePairingOptions,
    ): Promise<FinishDevicePairingOutcome> => {
      const entry = sessions.get(pairingId);
      if (!entry || entry.state.status === "pending") {
        return {
          reason: "Pairing is not approved or has expired",
          status: "unavailable",
        };
      }
      if (entry.state.status === "finishing") {
        return {
          reason: "Device pairing completion is already in progress",
          status: "unavailable",
        };
      }
      const { approved } = entry.state;
      entry.state = { approved, cancelRequested: false, status: "finishing" };
      let paired = false;
      try {
        const outcome = await report(
          "user.devices.pairing.finish",
          pairingId,
          () =>
            finishPairingSession(
              dependencies,
              sessions,
              entry,
              approved,
              options,
            ),
        );
        paired = outcome.status === "paired";
        return outcome;
      } finally {
        if (!paired && sessions.get(pairingId) === entry) {
          if (
            entry.state.status === "finishing" &&
            entry.state.cancelRequested
          ) {
            sessions.delete(pairingId);
            wipePairingSession(entry);
            void cancelSessionOnServer(entry);
          } else {
            entry.state = { approved, status: "approved" };
          }
        }
      }
    },
    pollPairing: (pairingId: string) =>
      report("user.devices.pairing.poll", pairingId, () =>
        pollPairingSession(dependencies, sessions, pairingId),
      ),
    startPairing: () => startPairingSession(dependencies, sessions),
  };
}
