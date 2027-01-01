import type { Device } from "./device";
import type { World } from "./world";
import type { User } from "./worldTypes";

/** Pairs a blank install with `approver`. It never holds the root keys. */
export async function pairNewDevice(
  world: World,
  user: User,
  approver: Device,
  label: string,
): Promise<Device> {
  const device = await world.openBlankDevice(label);
  try {
    const started = await device.sdk.devices.startPairing();
    if (started.status !== "started")
      throw new Error(`${label} could not start pairing: ${started.status}`);
    const { pairingId, token } = started.pairing;
    const inspected = await approver.sdk.devices.inspectPairing(token);
    if (inspected.status !== "ready")
      throw new Error(`${label} could not be inspected: ${inspected.status}`);
    const approval = await approver.sdk.devices.approvePairing(
      inspected.candidate,
      { label },
    );
    if (approval.status !== "approved")
      throw new Error(`${label} was not approved: ${approval.status}`);
    const polled = await device.sdk.devices.pollPairing(pairingId);
    if (polled.status !== "approved")
      throw new Error(`${label} did not hear the approval: ${polled.status}`);
    const finished = await device.sdk.devices.finishPairing(pairingId);
    if (finished.status !== "paired")
      throw new Error(`${label} could not finish pairing: ${finished.status}`);
    return world.attachDevice(user, device);
  } catch (error) {
    device.dispose();
    throw error;
  }
}
