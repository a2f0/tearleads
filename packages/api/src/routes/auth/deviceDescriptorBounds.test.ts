import { beforeAll, expect, test } from "bun:test";
import {
  generateUserDeviceKeys,
  type UserDeviceStateBundle,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import { createTestUser } from "@tearleads/test-utils";
import {
  MAX_USER_DEVICE_DESCRIPTOR_BYTES,
  SEALED_USER_DEVICE_FIELD_OVERHEAD_BYTES,
} from "@tearleads/validators/util";
import { commitUserDeviceState } from "../../../test/helpers/api";
import {
  buildPairingRequest,
  createPairingRequest,
} from "../../../test/helpers/auth/devicePairing";
import {
  authorUserDeviceTransition,
  loadVerifiedUserDeviceChain,
} from "../../../test/helpers/auth/deviceStateFixtures";
import { registerAndAuthenticate } from "../../../test/helpers/registerUser";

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

function sendPairingRequest(sealedDescriptor: string, directClientIp: string) {
  const { body } = buildPairingRequest(
    generateUserDeviceKeys(),
    sealedDescriptor,
  );
  return createPairingRequest(body, directClientIp);
}

test("a pairing request's sealed descriptor is bounded before it is relayed", async () => {
  // The server only relays the descriptor, so one at the bound is taken.
  expect(
    (
      await sendPairingRequest(
        sealedOf(LARGEST_SEALED_DESCRIPTOR),
        "198.51.100.60",
      )
    ).status,
  ).toBe(200);
  const oversized = await sendPairingRequest(
    sealedOf(LARGEST_SEALED_DESCRIPTOR + 3),
    "198.51.100.61",
  );
  expect(oversized.status).toBe(400);
});

/** Alice's next state, adding a device with `encryptedDescriptor` swapped in. */
async function nextStateWithDescriptor(
  encryptedDescriptor: string,
): Promise<UserDeviceStateBundle> {
  const progress = await loadVerifiedUserDeviceChain(alice);
  const added = generateUserDeviceKeys();
  const { bundle } = await authorUserDeviceTransition({
    addDevices: [
      {
        descriptor: { os: "Android 16", platform: "android" },
        device: added,
      },
    ],
    progress,
    signer: "root",
    user: alice,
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
