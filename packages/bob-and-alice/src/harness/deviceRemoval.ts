import { expect } from "bun:test";
import { bytesToBase64 } from "@tearleads/encoding";
import type { KnownContent } from "./accessModel";
import type { Device } from "./device";
import { localDocumentText, readText } from "./documentReads";
import { assertNoLeak } from "./expectations";
import { trace } from "./trace";
import { until } from "./until";
import type { SharedDocument, User, World } from "./world";
import { expectNoFileLeak } from "./worldAttachments";
import type { RemovedDevice } from "./worldTypes";

const NOTHING: KnownContent = { files: [], texts: [] };

/** What `device` is called in its user's signed list, as it says offline too. */
function enrolledDeviceId(device: Device): string {
  // `device:<id>:<hash of the state that added it>`
  const [, id] =
    device.heldSecrets().artifactSigner?.deviceName.split(":") ?? [];
  if (!id) throw device.failure("is not in its user's list of devices");
  return id;
}

/** The keys of its user that `device` holds, newest first. */
export function userKeys(device: Device): readonly string[] {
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
 * new key from then on that none of their installs had. `by` holds it at once if it
 * stays. The others get it with their next sign-in or once they need it to read
 * something, which `expectAccess` shows.
 */
export async function removeDevice(
  world: World,
  user: User,
  device: Device,
  by: Device,
): Promise<void> {
  trace("removeDevice");
  const index = user.devices.indexOf(device);
  if (index < 0 || !user.devices.includes(by)) {
    throw new Error("Device does not belong to this user");
  }
  const known = new Set(user.devices.flatMap(userKeys));
  const outcome = await by.sdk.devices.remove(enrolledDeviceId(device));
  if (outcome.status !== "removed") {
    throw by.failure(`could not remove ${device.label}: ${outcome.status}`);
  }
  const knownBefore = world.model.allVisibleWithoutAccess(user.userId);
  user.devices.splice(index, 1);
  user.removedDevices.push({ device, knownBefore });
  if (by !== device) {
    await by.idle();
    const hasNewKey = userKeys(by).some((key) => !known.has(key));
    expect({ device: by.label, hasNewKey }).toEqual({
      device: by.label,
      hasNewKey: true,
    });
  }
  device.setOnline(true);
  await until(
    () => isSignedOut(device),
    `${device.label} to be signed out after its removal`,
  );
}

/**
 * A removed device cannot sign in again, and has nothing of `documents` that was
 * written after its removal. It may still have what its user could read before,
 * and its own edits that it had not sent.
 */
export async function expectStaysRemoved(
  world: World,
  documents: readonly SharedDocument[],
  { device, knownBefore }: RemovedDevice,
): Promise<void> {
  expect({
    device: device.label,
    isSignedOut: await isSignedOut(device),
    signsIn: await device.sdk.session.login(),
  }).toEqual({ device: device.label, isSignedOut: true, signsIn: false });
  for (const document of documents) {
    const { documentId } = document;
    await readText(device, world.documentRef(document)).catch(() => null);
    const text = await localDocumentText(device, documentId);
    trace(`${device.label} removed read=${text}`);
    const { files, texts } = knownBefore.get(documentId) ?? NOTHING;
    assertNoLeak(world, document, device, text, texts);
    await expectNoFileLeak(device, document, files);
  }
}
