import type {
  UserDeviceChainDevice,
  UserDeviceChainProgress,
} from "./userDeviceStateTypes";

export function activeUserDevices(
  progress: UserDeviceChainProgress,
): UserDeviceChainDevice[] {
  return progress.devices.filter((device) => device.removedVersion === null);
}
