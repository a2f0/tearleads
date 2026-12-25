import type { Device } from "./device";
import type { Folder } from "./worldTypes";

/**
 * A folder as the API serves it to `device` now. The client of the page keeps what
 * it has read, and without realtime hints nothing makes it read again, so its copy
 * is dropped first.
 */
export async function readServedFolder(device: Device, folder: Folder) {
  const { apiClient } = device.sdk.containerContents.workflowRuntime();
  apiClient.evictContainerWriterProjection(folder.id);
  const served = await apiClient.getContainerWriterProjection(folder.id);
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
