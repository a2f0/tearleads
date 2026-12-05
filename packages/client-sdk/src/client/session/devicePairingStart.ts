import type { ApiClient } from "@tearleads/api-client";
import {
  computeDevicePairingCommitment,
  createDevicePairingNonceHex,
  formatDevicePairingSasCode,
  formatDevicePairingToken,
  generateUserDeviceKeys,
  sealDevicePairingDescriptor,
  signDevicePairingRequest,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import { Unavailable } from "./deviceChainRead";
import { normalizeDeviceDescriptor } from "./deviceDescriptorInput";
import {
  type InternalPairingSession,
  pruneExpiredSessions,
} from "./devicePairingInitiatorState";
import type {
  StartDevicePairingOptions,
  StartDevicePairingOutcome,
} from "./devicePairingTypes";

/**
 * New device: generates fresh device keys, opens a pairing rendezvous for
 * them, and returns the token and SAS code to show. The pairing nonce exists
 * before the rendezvous so the device's descriptor can be sealed under it; the
 * nonce itself travels only in the token, never to the server.
 */
export async function startPairingSession(
  api: Pick<ApiClient, "createDevicePairingResult">,
  sessions: Map<string, InternalPairingSession>,
  options?: StartDevicePairingOptions,
): Promise<StartDevicePairingOutcome> {
  let descriptor: ReturnType<typeof normalizeDeviceDescriptor>;
  try {
    descriptor = normalizeDeviceDescriptor(options?.descriptor);
  } catch (error) {
    if (error instanceof Unavailable) {
      return { reason: error.message, status: "unavailable" };
    }
    throw error;
  }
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
  const pairingNonceHex = createDevicePairingNonceHex();
  let stored = false;
  try {
    const sealedDescriptor =
      descriptor === null
        ? null
        : await sealDevicePairingDescriptor({
            descriptor,
            deviceId: deviceKeys.deviceId,
            pairingNonceHex,
          });
    const created = await api.createDevicePairingResult(
      {
        deviceId: deviceKeys.deviceId,
        encapsulationPublicKey,
        sealedDescriptor,
        selfSignature,
        signingPublicKey,
      },
      { reportErrors: false },
    );
    if (!created.ok) {
      return { reason: created.message, status: "unavailable" };
    }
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
    stored = true;
    return {
      pairing: {
        expiresAt: created.data.expiresAt,
        pairingId: created.data.pairingId,
        sasCode,
        token,
      },
      status: "started",
    };
  } finally {
    if (!stored) {
      deviceKeys.signingKeyPair.signingPrivateKey.fill(0);
      deviceKeys.encapsulationKeyPair.secretKey.fill(0);
    }
  }
}
