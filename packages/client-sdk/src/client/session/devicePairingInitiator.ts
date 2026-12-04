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
  verifyDevicePairingApprovalTag,
} from "@tearleads/crypto";
import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";

export interface StartedDevicePairing {
  readonly pairingId: string;
  readonly statusToken: string;
  readonly pairingNonceHex: string;
  readonly commitmentHex: string;
  readonly sasCode: string;
  readonly token: string;
  readonly expiresAt: string;
  readonly deviceKeys: UserDeviceKeys;
}

export type PollDevicePairingOutcome =
  | { readonly status: "pending"; readonly expiresAt: string }
  | {
      readonly status: "completed";
      readonly userId: string;
      readonly rootSigningPublicKey: Uint8Array;
      readonly rootRecoveryPublicKey: Uint8Array;
      readonly rootSigningFingerprint: string;
      readonly headStateHash: string;
    }
  | { readonly status: "expired" }
  | { readonly status: "unavailable"; readonly reason: string };

/**
 * Initiating device (unauthenticated): generates fresh device keys, registers
 * them at the rendezvous, and returns the out-of-band pairing token & SAS code.
 */
export async function startDevicePairing(
  api: Pick<ApiClient, "createDevicePairingResult">,
): Promise<StartedDevicePairing> {
  const deviceKeys = generateUserDeviceKeys();
  const signingPublicKey = bytesToBase64(
    deviceKeys.signingKeyPair.signingPublicKey,
  );
  const encapsulationPublicKey = bytesToBase64(
    deviceKeys.encapsulationKeyPair.publicKey,
  );
  const selfSignature = signDevicePairingRequest({
    deviceId: deviceKeys.deviceId,
    signingPrivateKey: deviceKeys.signingKeyPair.signingPrivateKey,
    signingPublicKey: deviceKeys.signingKeyPair.signingPublicKey,
    encapsulationPublicKey: deviceKeys.encapsulationKeyPair.publicKey,
  });

  const result = await api.createDevicePairingResult(
    {
      deviceId: deviceKeys.deviceId,
      encapsulationPublicKey,
      selfSignature,
      signingPublicKey,
    },
    { reportErrors: false },
  );
  if (!result.ok) {
    throw new Error(result.message || "Could not start device pairing.");
  }

  const { expiresAt, pairingId, statusToken } = result.data;
  const pairingNonceHex = createDevicePairingNonceHex();
  const commitmentHex = computeDevicePairingCommitment({
    deviceId: deviceKeys.deviceId,
    encapsulationPublicKey,
    pairingId,
    signingPublicKey,
  });
  const sasCode = formatDevicePairingSasCode(commitmentHex);
  const token = formatDevicePairingToken({
    commitmentHex,
    pairingId,
    pairingNonceHex,
    version: 1,
  });

  return {
    commitmentHex,
    deviceKeys,
    expiresAt,
    pairingId,
    pairingNonceHex,
    sasCode,
    statusToken,
    token,
  };
}

/**
 * Initiating device (unauthenticated): polls the rendezvous and verifies the
 * approving device's HMAC approval tag against the local `pairingNonceHex`.
 */
export async function pollDevicePairing(
  api: Pick<ApiClient, "getDevicePairingStatusResult">,
  started: StartedDevicePairing,
): Promise<PollDevicePairingOutcome> {
  const result = await api.getDevicePairingStatusResult(
    started.pairingId,
    started.statusToken,
    { reportErrors: false },
  );
  if (!result.ok) {
    if (result.status === 404) return { status: "expired" };
    return { status: "unavailable", reason: result.message };
  }
  if (result.data.status === "pending") {
    return { expiresAt: result.data.expiresAt, status: "pending" };
  }

  const {
    approvalTag,
    headStateHash,
    pairingId,
    rootRecoveryPublicKey: rootRecoveryB64,
    rootSigningPublicKey: rootSigningB64,
    userId,
  } = result.data;
  if (
    pairingId !== started.pairingId ||
    !verifyDevicePairingApprovalTag({
      approvalTag,
      headStateHash,
      pairingId: started.pairingId,
      pairingNonceHex: started.pairingNonceHex,
      rootRecoveryPublicKey: rootRecoveryB64,
      rootSigningPublicKey: rootSigningB64,
      userId,
    })
  ) {
    throw new KeyingVerificationError(
      "signature_mismatch",
      "Device pairing approval failed authenticity verification",
    );
  }

  const rootSigningPublicKey = base64ToBytes(rootSigningB64);
  const rootRecoveryPublicKey = base64ToBytes(rootRecoveryB64);
  const rootSigningFingerprint = await toFingerprint(rootSigningPublicKey);
  return {
    headStateHash,
    rootRecoveryPublicKey,
    rootSigningFingerprint,
    rootSigningPublicKey,
    status: "completed",
    userId,
  };
}

/** Best-effort cancellation of a pairing rendezvous on the initiating device. */
export async function cancelDevicePairing(
  api: Pick<ApiClient, "cancelDevicePairingResult">,
  started: Pick<StartedDevicePairing, "pairingId" | "statusToken">,
): Promise<void> {
  await api
    .cancelDevicePairingResult(started.pairingId, started.statusToken, {
      reportErrors: false,
    })
    .catch(() => undefined);
}
