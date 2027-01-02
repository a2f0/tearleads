import type { Device } from "@tearleads/bob-and-alice/harness/device";
import type {
  SharedDocument,
  World,
} from "@tearleads/bob-and-alice/harness/world";

/**
 * An unsent edit waits for its user when the note is in another place than where
 * they wrote it, as other people may read it there. Agrees for the user of
 * `device`, but only to a place that the note has now: the device may still be
 * learning of several moves. It must not ask about a note that never moved.
 */
export async function agreeToNewPlace(
  world: World,
  device: Device,
  { documentId }: SharedDocument,
): Promise<void> {
  const { model } = world;
  const queries = device.sdk.containerContents.documentQueries();
  for (const row of await queries.listPendingWrites()) {
    if (row.remoteId !== documentId || !row.heldPlace) continue;
    const { heldPath } = row.heldPlace;
    const path = heldPath.split("/").filter((id) => id !== "");
    if (![documentId, ...path].some((id) => model.hasMoved(id))) {
      throw device.failure("holds an edit of a note that did not move");
    }
    const places = model
      .documentContainers(documentId)
      .map((id) => model.containerPath(id).join("/"));
    if (!places.includes(path.join("/"))) continue;
    const { localId, objectKind } = row;
    await queries.confirmHeldPlace({ heldPath, localId, objectKind });
  }
}
