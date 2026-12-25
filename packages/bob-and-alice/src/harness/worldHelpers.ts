import type { Device } from "./device";
import type { User } from "./worldTypes";

export function primary(user: User): Device {
  const device = user.devices[0];
  if (!device) throw new Error(`${user.name} has no device`);
  return device;
}

/** Org mutations refresh the verified directory, as the org manager does. */
export async function settleOrganizationMutation(
  device: Device,
): Promise<void> {
  await device.idle();
  await device.sdk.organizations.loadDirectoryAndGroupsAfterMutation();
}

/**
 * A write the actor may make settles with nothing of it left queued. One
 * that is still queued once the device is idle never reached the API: it
 * was refused, or it is too large for one request and is never sent.
 */
export async function requireWriteReachedApi(
  device: Device,
  documentId: string,
  write: "create" | "edit",
): Promise<void> {
  const pending = await device.sdk.containerContents
    .documentQueries()
    .listPendingWrites();
  if (pending.some((item) => item.remoteId === documentId)) {
    throw device.failure(`${write} did not reach the API`);
  }
}

/**
 * Admits `member` onto `device` via their identity link once per live `Device`
 * instance, matching the product's Add by Identity Link flow without repeating
 * already-verified admissions in the same world.
 */
export function createAdmitOnce(): (
  device: Device,
  member: User,
) => Promise<void> {
  const admittedByDevice = new WeakMap<Device, Set<string>>();
  return async (device, member) => {
    const admitted = admittedByDevice.get(device);
    if (admitted?.has(member.userId)) return;
    const link = await primary(member).sdk.userIdentities.createLink(
      "https://app.example.test",
    );
    await device.sdk.userIdentities.verifyLink(link);
    const next = admitted ?? new Set<string>();
    next.add(member.userId);
    admittedByDevice.set(device, next);
  };
}
