import { generateUserDeviceKeys } from "@tearleads/crypto";
import { signedDevicePairingFields } from "@tearleads/crypto/user-device-state-test-fixtures";
import { routeApp } from "../../../src/routeApp";

/** What a new device sends to be paired. */
export function buildPairingRequest(
  device = generateUserDeviceKeys(),
  sealedDescriptor: string | null = null,
) {
  return {
    device,
    body: { ...signedDevicePairingFields(device), sealedDescriptor },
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
