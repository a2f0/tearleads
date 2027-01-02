import type { Device } from "./device";
import { servedContainer } from "./servedState";
import type { Folder } from "./worldTypes";

/** A folder as the API serves it to `device` now. */
export async function readServedFolder(device: Device, folder: Folder) {
  const served = await servedContainer(device, folder.id);
  if (!served) throw device.failure(`does not get the folder ${folder.name}`);
  return served;
}

/** The epoch of the folder's key, as the API serves it to `device` now. */
export async function readServedKeyEpoch(
  device: Device,
  folder: Folder,
): Promise<number> {
  const key = (await readServedFolder(device, folder)).containerKeks.at(-1);
  if (!key) throw device.failure(`gets no key epoch of ${folder.name}`);
  return key.containerKeyEpoch;
}
