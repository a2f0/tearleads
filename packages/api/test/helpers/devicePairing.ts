import {
  generateUserDeviceKeys,
  signDevicePairingRequest,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import { routeApp } from "../../src/routeApp";

/** What a new device sends to be paired. */
export function buildPairingRequest(
  device = generateUserDeviceKeys(),
  sealedDescriptor: string | null = null,
) {
  const signingPublicKey = bytesToBase64(
    device.signingKeyPair.signingPublicKey,
  );
  const encapsulationPublicKey = bytesToBase64(
    device.encapsulationKeyPair.publicKey,
  );
  const selfSignature = signDevicePairingRequest({
    deviceId: device.deviceId,
    signingPrivateKey: device.signingKeyPair.signingPrivateKey,
    signingPublicKey: device.signingKeyPair.signingPublicKey,
    encapsulationPublicKey: device.encapsulationKeyPair.publicKey,
  });
  return {
    device,
    body: {
      deviceId: device.deviceId,
      encapsulationPublicKey,
      sealedDescriptor,
      selfSignature,
      signingPublicKey,
    },
  };
}

export function createPairingRequest(body: unknown, directClientIp?: string) {
  return routeApp.fetch(
    new Request("http://localhost/auth/device-pairing", {
      method: "POST",
      headers: {
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    }),
    directClientIp ? { directClientIp } : undefined,
  );
}
