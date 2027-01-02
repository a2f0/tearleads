import { expect } from "bun:test";
import { bytesToBase64 } from "@tearleads/encoding";
import type { Device } from "./device";
import { localDocumentText, readText } from "./documentReads";
import { assertNoLeak } from "./expectations";
import { trace } from "./trace";
import { until } from "./until";
import type { SharedDocument, User, World } from "./world";
import type { RemovedDevice } from "./worldTypes";

/** What `device` is called in its user's signed list, as it says offline too. */
function enrolledDeviceId(device: Device): string {
  // `device:<id>:<hash of the state that added it>`
  const [, id] =
    device.heldSecrets().artifactSigner?.deviceName.split(":") ?? [];
  if (!id) throw device.failure("is not in its user's list of devices");
  return id;
}

/** The keys of its user that `device` holds, newest first. */
function userKeys(device: Device): readonly string[] {
  return device.heldSecrets().userEncryptionSecretKeys.map(bytesToBase64);
}

/** Lets `device` ask the server for something, and sees whether it may. */
async function isSignedOut(device: Device): Promise<boolean> {
  if (!device.sdk.session.isAuthenticated) return true;
  await (await device.tree()).refresh().catch(() => false);
  return !device.sdk.session.isAuthenticated;
}

/**
 * `by`, another install of `user` or `device` itself, takes `device` off the
 * account. It goes on running, and online, as a stolen one would. The user has a
 * new key from then on that `device` did not have.
 */
export async function removeDevice(
  world: World,
  user: User,
  device: Device,
  by: Device,
): Promise<void> {
  trace("removeDevice");
  const index = user.devices.indexOf(device);
  if (index < 0) throw new Error("Device does not belong to this user");
  const known = userKeys(device);
  const outcome = await by.sdk.devices.remove(enrolledDeviceId(device));
  if (outcome.status !== "removed") {
    throw by.failure(`could not remove ${device.label}: ${outcome.status}`);
  }
  const textsBefore = world.model.allTextsVisibleWithoutAccess(user.userId);
  user.devices.splice(index, 1);
  user.removedDevices.push({ device, textsBefore });
  if (by !== device) {
    await by.idle();
    const [newest] = userKeys(by);
    expect({
      device: by.label,
      hasNewKey: newest !== undefined && !known.includes(newest),
    }).toEqual({ device: by.label, hasNewKey: true });
  }
  device.setOnline(true);
  await until(
    () => isSignedOut(device),
    `${device.label} to be signed out after its removal`,
  );
}

/**
 * A removed device cannot sign in, and has nothing of `document` that was written
 * after its removal. It may still have what its user could read before, and its
 * own edits that it had not sent.
 */
export async function expectStaysRemoved(
  world: World,
  document: SharedDocument,
  { device, textsBefore }: RemovedDevice,
): Promise<void> {
  const { documentId } = document;
  const { containerIds } = world.documentRef(document);
  await readText(device, { containerIds, documentId }).catch(() => null);
  const text = await localDocumentText(device, documentId);
  trace(`${device.label} removed read=${text}`);
  assertNoLeak(
    world,
    document,
    device,
    text,
    textsBefore.get(documentId) ?? [],
  );
  expect({
    device: device.label,
    isSignedOut: await isSignedOut(device),
  }).toEqual({ device: device.label, isSignedOut: true });
}
