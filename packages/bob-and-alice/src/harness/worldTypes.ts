import type { Device, DeviceKeys } from "./device";

export type { WorldOptions } from "./engineDeviceTypes";

export interface User {
  readonly name: string;
  readonly userId: string;
  readonly keys: DeviceKeys;
  /** Every install of this identity, first-registered first. */
  readonly devices: Device[];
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
