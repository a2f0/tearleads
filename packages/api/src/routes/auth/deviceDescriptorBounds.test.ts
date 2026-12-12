import { beforeAll, expect, test } from "bun:test";
import {
  authorUserDeviceState,
  generateUserDeviceKeys,
  signDevicePairingRequest,
  type UserDeviceStateBundle,
  type UserDeviceStateLink,
  verifyUserDeviceChain,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import { createTestUser } from "@tearleads/test-utils";
import {
  MAX_USER_DEVICE_DESCRIPTOR_BYTES,
  SEALED_USER_DEVICE_FIELD_OVERHEAD_BYTES,
} from "@tearleads/validators/util";
import {
  commitUserDeviceState,
  fetchUserDeviceChain,
} from "../../../test/helpers/api";
import { registerAndAuthenticate } from "../../../test/helpers/registerUser";
import { routeApp } from "../../routeApp";

/** The most bytes a sealed descriptor holds: its IV, plaintext, and tag. */
const LARGEST_SEALED_DESCRIPTOR =
  SEALED_USER_DEVICE_FIELD_OVERHEAD_BYTES + MAX_USER_DEVICE_DESCRIPTOR_BYTES;

/** Canonical base64 of `bytes` random bytes, standing in for a sealed value. */
function sealedOf(bytes: number): string {
  return bytesToBase64(crypto.getRandomValues(new Uint8Array(bytes)));
}

const alice = createTestUser();

beforeAll(async () => {
  await registerAndAuthenticate(alice);
});

function createPairingRequest(
  sealedDescriptor: string,
  directClientIp: string,
) {
  const device = generateUserDeviceKeys();
  const body = {
    deviceId: device.deviceId,
    encapsulationPublicKey: bytesToBase64(
      device.encapsulationKeyPair.publicKey,
    ),
    sealedDescriptor,
    selfSignature: signDevicePairingRequest({
      deviceId: device.deviceId,
      encapsulationPublicKey: device.encapsulationKeyPair.publicKey,
      signingPrivateKey: device.signingKeyPair.signingPrivateKey,
      signingPublicKey: device.signingKeyPair.signingPublicKey,
    }),
    signingPublicKey: bytesToBase64(device.signingKeyPair.signingPublicKey),
  };
  return routeApp.fetch(
    new Request("http://localhost/auth/device-pairing", {
      body: JSON.stringify(body),
      headers: { "content-type": "application/json" },
      method: "POST",
    }),
    { directClientIp },
  );
}

test("a pairing request's sealed descriptor is bounded before it is relayed", async () => {
  // The server only relays the descriptor, so one at the bound is taken.
  expect(
    (
      await createPairingRequest(
        sealedOf(LARGEST_SEALED_DESCRIPTOR),
        "198.51.100.60",
      )
    ).status,
  ).toBe(200);
  const oversized = await createPairingRequest(
    sealedOf(LARGEST_SEALED_DESCRIPTOR + 3),
    "198.51.100.61",
  );
  expect(oversized.status).toBe(400);
});

/** Alice's next state, adding a device with `encryptedDescriptor` swapped in. */
async function nextStateWithDescriptor(
  encryptedDescriptor: string,
): Promise<UserDeviceStateBundle> {
  const served = (await (
    await fetchUserDeviceChain(alice.userId, alice.token)
  ).json()) as { links: UserDeviceStateLink[] };
  const identity = {
    rootRecoveryPublicKey: alice.kem.publicKey,
    rootSigningPublicKey: alice.signing.signingPublicKey,
    userId: alice.userId,
  };
  const verified = await verifyUserDeviceChain({
    identity,
    links: served.links,
  });
  if (!verified.ok) throw verified.error;
  const added = generateUserDeviceKeys();
  const { bundle } = await authorUserDeviceState({
    addDevices: [
      {
        descriptor: { os: "Android 16", platform: "android" },
        deviceId: added.deviceId,
        encapsulationPublicKey: added.encapsulationKeyPair.publicKey,
        label: null,
        signingPublicKey: added.signingKeyPair.signingPublicKey,
      },
    ],
    identity,
    keyEpochSecrets: [alice.userKeyEpochSecret],
    progress: verified.value,
    removeDeviceIds: [],
    signedAt: new Date().toISOString(),
    signer: {
      kind: "root",
      signingPrivateKey: alice.signing.signingPrivateKey,
    },
  });
  const { state } = bundle.link;
  return {
    ...bundle,
    link: {
      ...bundle.link,
      state: {
        ...state,
        devices: state.devices.map((device) =>
          device.deviceId === added.deviceId
            ? { ...device, encryptedDescriptor }
            : device,
        ),
      },
    },
  };
}

test("a device state's sealed descriptor is bounded before it is verified", async () => {
  const oversized = await commitUserDeviceState(
    await nextStateWithDescriptor(sealedOf(LARGEST_SEALED_DESCRIPTOR + 3)),
    alice.token,
  );
  expect(oversized.status).toBe(400);
  expect(await oversized.json()).toEqual({ error: "Invalid request" });

  // At the bound the body is well formed and reaches the verifier, which
  // refuses its signature: the swapped descriptor is not the one signed.
  const fits = await commitUserDeviceState(
    await nextStateWithDescriptor(sealedOf(LARGEST_SEALED_DESCRIPTOR)),
    alice.token,
  );
  expect(fits.status).toBe(403);
});
