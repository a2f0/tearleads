import type { Device } from "../../harness/device";
import { readText } from "../../harness/documentReads";
import type { SharedDocument, User, World } from "../../harness/world";

/** What a device that `reader` has just signed in on finds in every folder. */
export async function everythingThatReads(current: World, reader: User) {
  const device = await current.newDevice(reader);
  const tree = await device.tree();
  await tree.refresh();
  await device.idle();
  await tree.refreshLocalContainers();
  const texts: string[] = [];
  for (const { id } of tree.getSnapshot().nodes) {
    const listed =
      await device.sdk.containerContents.discoverContainerDocuments(id);
    for (const { documentId } of listed ?? []) {
      if (!documentId) continue;
      const text = await readText(device, { containerIds: [id], documentId });
      // The reader's own contact has no text.
      if (text) texts.push(text);
    }
  }
  return texts.sort();
}

/** Where `device` shows the folder "Private" and the notes, by the names of the folders. */
export async function shownPlaces(
  device: Device,
  notes: readonly SharedDocument[],
) {
  const { nodes } = (await device.tree()).getSnapshot();
  const nameOf = (id: string | null | undefined) =>
    nodes.find((node) => node.id === id)?.name;
  const secret = nodes.find(({ name }) => name === "Private");
  const rows = (await device.sdk.documents.list())?.rows ?? [];
  return [
    nameOf(secret?.parentId),
    ...notes.map(({ documentId }) =>
      nameOf(rows.find((row) => row.documentId === documentId)?.containerId),
    ),
  ];
}
