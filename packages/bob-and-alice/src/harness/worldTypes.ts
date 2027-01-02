import type { KnownContent } from "./accessModel";
import type { Device, DeviceKeys } from "./device";

export type { WorldOptions } from "./engineDeviceTypes";

/** An install that its user took off the account while it was running. */
export interface RemovedDevice {
  readonly device: Device;
  /** What its user could have read by then, by document. */
  readonly knownBefore: ReadonlyMap<string, KnownContent>;
}

export interface User {
  readonly name: string;
  readonly userId: string;
  readonly keys: DeviceKeys;
  /** Every install of this identity, first-registered first. */
  readonly devices: Device[];
  /** The installs that are not part of it any more, first-removed first. */
  readonly removedDevices: RemovedDevice[];
}

/** The install that registered `user`. */
export function originalDevice(user: User): Device {
  const [device] = user.devices;
  if (!device) throw new Error(`${user.name} has no device`);
  return device;
}

export interface Folder {
  readonly id: string;
  readonly name: string;
}

export interface Group {
  readonly id: string;
  readonly name: string;
}

export interface SharedDocument {
  readonly documentId: string;
  /** The folder it was created in; links add others in the model. */
  readonly containerId: string;
}
