import type { PendingWriteQueueItem } from "@tearleads/client-sdk";
import type { AccessModel } from "./accessModel";
import type { Device } from "./device";

/**
 * A change that was not sent before its folder moved waits for its user, if the
 * device cannot rule out that somebody new reads it at the new place. Agrees for
 * the user of `device` to what `rows` wait for, but only to a place that a folder
 * has now, as the device may still be learning of several moves. It must not ask
 * about anything that never moved. Returns whether one of `rows` waits for this.
 */
export async function agreeToMoves(
  model: AccessModel,
  device: Device,
  rows: readonly PendingWriteQueueItem[],
): Promise<boolean> {
  const queries = device.sdk.containerContents.documentQueries();
  let isAsked = false;
  for (const { heldPlace, localId, objectKind, remoteId } of rows) {
    if (!heldPlace) continue;
    isAsked = true;
    const { heldPath } = heldPlace;
    const path = heldPath.split("/").filter((id) => id !== "");
    if (![remoteId ?? localId, ...path].some((id) => model.hasMoved(id))) {
      throw device.failure("was asked about a move that never was");
    }
    // The path of a folder begins with the folder, which may be new.
    const folders = path[0] === localId ? path.slice(1) : path;
    const [folder] = folders;
    const isTrue =
      folder !== undefined &&
      model.containerPath(folder).join("/") === folders.join("/");
    if (isTrue) {
      await queries.confirmHeldPlace({ heldPath, localId, objectKind });
    }
  }
  return isAsked;
}
