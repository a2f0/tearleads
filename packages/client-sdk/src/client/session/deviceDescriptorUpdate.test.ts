import { expect, test } from "bun:test";
import { createUser } from "../../../test/helpers/client/deviceEnrollmentFixtures";
import { updateUserDeviceDescriptor } from "./deviceDescriptorUpdate";
import { listUserDevices } from "./deviceManagement";
import { renameUserDevice } from "./deviceRename";

/** A user whose laptop and phone are both enrolled, with no descriptors. */
async function twoInstalls(name: string) {
  const user = await createUser();
  const laptop = await user.install(`${name}-laptop`);
  const phone = await user.install(`${name}-phone`);
  await laptop.enroll();
  await phone.enroll();
  await laptop.enroll();
  const phoneId = (await phone.held())?.deviceId;
  if (!phoneId) throw new Error("the phone is enrolled");
  return { laptop, phone, phoneId, user };
}

test("any active device corrects another's descriptor, and clears it", async () => {
  const { laptop, phone, phoneId, user } = await twoInstalls("describe");
  try {
    await renameUserDevice(laptop.input, phoneId, "Phone");
    expect(
      await updateUserDeviceDescriptor(laptop.input, phoneId, {
        os: "  Android 16 ",
        platform: "android",
      }),
    ).toEqual({
      descriptor: { os: "Android 16", platform: "android" },
      status: "updated",
    });
    // The phone reads what the laptop wrote, and its label is kept.
    expect(
      (await listUserDevices(phone.input)).find(
        (device) => device.deviceId === phoneId,
      ),
    ).toMatchObject({
      descriptor: { os: "Android 16", platform: "android" },
      label: "Phone",
    });

    expect(
      await updateUserDeviceDescriptor(phone.input, phoneId, null),
    ).toEqual({ descriptor: null, status: "updated" });
    expect(
      (await listUserDevices(laptop.input)).find(
        (device) => device.deviceId === phoneId,
      ),
    ).toMatchObject({ descriptor: null, label: "Phone" });
  } finally {
    user.close();
  }
});

test("a descriptor that cannot be sealed is refused before the chain is read", async () => {
  const { laptop, phoneId, user } = await twoInstalls("describe-refused");
  try {
    // Offline, a read of the chain would fail for another reason, so this
    // reason shows the descriptor was refused before any request.
    user.server.offline = true;
    expect(
      await updateUserDeviceDescriptor(laptop.input, phoneId, {
        os: "Android\u202e16",
        platform: "android",
      }),
    ).toEqual({
      reason:
        "Device operating system must be plain text, without control or invisible formatting characters.",
      status: "unavailable",
    });
  } finally {
    user.close();
  }
});

test("only an active device's descriptor can be updated", async () => {
  const { laptop, user } = await twoInstalls("describe-unknown");
  try {
    expect(
      await updateUserDeviceDescriptor(laptop.input, crypto.randomUUID(), {
        os: null,
        platform: "web",
      }),
    ).toEqual({ status: "not_active" });
  } finally {
    user.close();
  }
});
