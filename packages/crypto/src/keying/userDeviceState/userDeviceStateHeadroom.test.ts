import { expect, test } from "bun:test";
import {
  MAX_DEVICE_SIGNED_USER_DEVICE_STATE_VERSION,
  MAX_DEVICE_SIGNED_USER_KEY_EPOCH,
  MAX_USER_DEVICE_STATE_VERSION,
  MAX_USER_KEY_EPOCH,
} from "@tearleads/validators/util";
import { KeyingVerificationError } from "../index";
import {
  normalizeUnsignedUserDeviceState,
  toUnsignedUserDeviceState,
} from "./userDeviceState";
import {
  createUserDevices,
  UserDeviceChainFixture,
} from "./userDeviceState.testFixtures";
import type { UnsignedUserDeviceState } from "./userDeviceStateTypes";

const OTHER_HASH = "b".repeat(64);

function refusal(value: unknown): string {
  try {
    normalizeUnsignedUserDeviceState(value);
  } catch (error) {
    if (error instanceof KeyingVerificationError) return error.code;
    throw error;
  }
  return "accepted";
}

test("state normalization reserves headroom past device-signed caps for root", async () => {
  const [laptop, phone] = createUserDevices(2);
  if (!laptop || !phone) throw new Error("missing device");
  const chain = await UserDeviceChainFixture.start(laptop);
  const paired = await chain.apply({ add: [phone], signer: laptop });
  const deviceSigned = toUnsignedUserDeviceState(paired.bundle.link.state);
  const rootSigned: UnsignedUserDeviceState = {
    ...deviceSigned,
    signerKind: "root",
    signerDeviceId: null,
    signerKeyFingerprint: deviceSigned.rootSigningKeyFingerprint,
  };

  // Device-signed states are accepted up to the device-signed soft caps.
  expect(
    refusal({
      ...deviceSigned,
      version: MAX_DEVICE_SIGNED_USER_DEVICE_STATE_VERSION,
      keyEpoch: MAX_DEVICE_SIGNED_USER_KEY_EPOCH,
      sealedUserKeyringHash: OTHER_HASH,
    }),
  ).toBe("accepted");

  // Entering version or key-epoch headroom with a device signer is unauthorized.
  expect(
    refusal({
      ...deviceSigned,
      version: MAX_DEVICE_SIGNED_USER_DEVICE_STATE_VERSION + 1,
    }),
  ).toBe("unauthorized");
  expect(
    refusal({
      ...deviceSigned,
      version: MAX_DEVICE_SIGNED_USER_KEY_EPOCH + 1,
      keyEpoch: MAX_DEVICE_SIGNED_USER_KEY_EPOCH + 1,
      sealedUserKeyringHash: OTHER_HASH,
    }),
  ).toBe("unauthorized");

  // Root-signed states are accepted all the way to the hard ceilings.
  expect(
    refusal({
      ...rootSigned,
      version: MAX_DEVICE_SIGNED_USER_DEVICE_STATE_VERSION + 1,
      keyEpoch: MAX_DEVICE_SIGNED_USER_KEY_EPOCH + 1,
      sealedUserKeyringHash: OTHER_HASH,
    }),
  ).toBe("accepted");
  expect(
    refusal({
      ...rootSigned,
      version: MAX_USER_DEVICE_STATE_VERSION,
      keyEpoch: MAX_USER_KEY_EPOCH,
      sealedUserKeyringHash: OTHER_HASH,
    }),
  ).toBe("accepted");

  // Past the hard ceilings, even root-signed states fail shape validation.
  expect(
    refusal({
      ...rootSigned,
      version: MAX_USER_DEVICE_STATE_VERSION + 1,
    }),
  ).toBe("invalid_shape");
  expect(
    refusal({
      ...rootSigned,
      version: MAX_USER_KEY_EPOCH + 1,
      keyEpoch: MAX_USER_KEY_EPOCH + 1,
      sealedUserKeyringHash: OTHER_HASH,
    }),
  ).toBe("invalid_shape");
});
