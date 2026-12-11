import { expect, test } from "bun:test";
import { signUserDeviceState } from "@tearleads/crypto/user-device-state-test-fixtures";
import { bytesToBase64 } from "@tearleads/encoding";
import { createUser } from "../../../test/helpers/client/deviceEnrollmentFixtures";
import { listUserDevices } from "./deviceManagement";
import { renameUserDevice } from "./deviceRename";

test("a descriptor that does not open reads as unknown and keeps its device's label", async () => {
  const user = await createUser();
  try {
    const laptop = await user.install("sealed-fields-laptop");
    const phone = await user.install("sealed-fields-phone");
    await laptop.enroll();
    await phone.enroll();
    await laptop.enroll();
    const laptopKeys = await laptop.held();
    const phoneKeys = await phone.held();
    if (laptopKeys?.status !== "enrolled" || !phoneKeys) {
      throw new Error("both installs are enrolled");
    }
    expect(
      await renameUserDevice(laptop.input, phoneKeys.deviceId, "Phone"),
    ).toEqual({ label: "Phone", status: "renamed" });

    // Any active device may write another's descriptor; the laptop writes
    // one for the phone that opens under no key.
    const progress = user.server.progress;
    const last = user.server.bundles.at(-1);
    if (!progress || !last) throw new Error("the chain has a head");
    const { head } = progress;
    const state = await signUserDeviceState(
      {
        ...head,
        devices: head.devices.map((device) =>
          device.deviceId === phoneKeys.deviceId
            ? {
                ...device,
                encryptedDescriptor: bytesToBase64(
                  crypto.getRandomValues(new Uint8Array(40)),
                ),
              }
            : device,
        ),
        prevStateHash: progress.stateHashes.at(-1) ?? null,
        signedAt: new Date().toISOString(),
        signerDeviceId: laptopKeys.deviceId,
        signerKeyFingerprint:
          head.devices.find((device) => device.deviceId === laptopKeys.deviceId)
            ?.signingKeyFingerprint ?? "",
        version: head.version + 1,
      },
      laptopKeys.signingKeyPair.signingPrivateKey,
    );
    const committed = await user.server.api.commitUserDeviceStateResult({
      keyEnvelopes: last.keyEnvelopes,
      link: { addedDeviceKeys: [], state, userEncryptionPublicKey: null },
      sealedUserKeyring: last.sealedUserKeyring,
    });
    expect(committed.ok).toBe(true);

    expect(await listUserDevices(laptop.input)).toEqual([
      expect.objectContaining({
        descriptor: null,
        deviceId: laptopKeys.deviceId,
        label: null,
      }),
      expect.objectContaining({
        descriptor: null,
        deviceId: phoneKeys.deviceId,
        label: "Phone",
      }),
    ]);
  } finally {
    user.close();
  }
});
