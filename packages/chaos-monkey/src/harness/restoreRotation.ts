import { expect } from "bun:test";
import type { Device } from "@tearleads/bob-and-alice/harness/device";
import { readText } from "@tearleads/bob-and-alice/harness/documentReads";
import type { Folder, World } from "@tearleads/bob-and-alice/harness/world";
import { heldSummary } from "@tearleads/bob-and-alice/harness/worldHelpers";
import { restoreDatabase, snapshotDatabase } from "./databaseSnapshot";
import { incidentCodes, sharedFolder } from "./sharedFolder";

export type SharedFolderState = Awaited<ReturnType<typeof sharedFolder>>;

/**
 * Sets up a shared folder, optionally links a second folder `Aux`, revokes Bob
 * to mark the document's content-key bundle stale, snapshots the database,
 * rotates the document DEK to epoch 2 with an edit, runs `beforeRestore` (for
 * example letting a peer device pull epoch 2), and restores the snapshot so
 * the server rewinds to epoch 1 while the local SQLite pin stays at epoch 2.
 */
export async function setupRestoredDekRotation(
  currentWorld: World,
  options: {
    readonly persistentAlice?: boolean;
    readonly extraFolder?: boolean;
    readonly beforeSnapshot?: (shared: SharedFolderState) => Promise<void>;
    readonly beforeRestore?: (shared: SharedFolderState) => Promise<void>;
  } = {},
): Promise<SharedFolderState> {
  const shared = await sharedFolder(
    currentWorld,
    options.persistentAlice !== undefined
      ? { persistentAlice: options.persistentAlice }
      : undefined,
  );
  if (options.extraFolder) {
    const aux = await currentWorld.createFolder(
      shared.alice,
      currentWorld.root(shared.alice),
      "Aux",
    );
    await currentWorld.linkDocument(shared.alice, shared.document, aux);
  }
  await currentWorld.revoke(shared.alice, shared.folder, shared.bob);
  if (options.beforeSnapshot) {
    await options.beforeSnapshot(shared);
  }
  const backup = await snapshotDatabase();
  await currentWorld.editDocument(
    shared.alice,
    shared.document,
    "seed\nrekeyed lost\n",
  );
  expect(
    await currentWorld.contentKeyEpoch(shared.alice, shared.document),
  ).toBe(2);
  if (options.beforeRestore) {
    await options.beforeRestore(shared);
  }
  await restoreDatabase(backup);
  return shared;
}

export async function expectFreshCopyAndRewindOnly(
  currentWorld: World,
  alice: SharedFolderState["alice"],
  document: SharedFolderState["document"],
  writer: Device,
  expectedText: string,
): Promise<Device> {
  const freshAlice = await currentWorld.newDevice(alice);
  expect(await readText(freshAlice, currentWorld.documentRef(document))).toBe(
    expectedText,
  );
  expect(incidentCodes(writer)).toEqual([
    "rollback document.content_key_rewind",
  ]);
  expect(incidentCodes(freshAlice)).toEqual([]);
  return freshAlice;
}

export async function setupRestoredDekRotationWithPeer(
  currentWorld: World,
  options: {
    readonly extraFolder?: boolean;
    readonly snapshotAfterPeerPull?: boolean;
  } = {},
) {
  const peerBox: { device: Device | null } = { device: null };
  const snapBox: {
    backup: Awaited<ReturnType<typeof snapshotDatabase>> | null;
  } = { backup: null };
  const shared = await setupRestoredDekRotation(currentWorld, {
    ...(options.extraFolder ? { extraFolder: true } : {}),
    beforeSnapshot: async (s) => {
      const peer = await currentWorld.newDevice(s.alice);
      expect(await readText(peer, currentWorld.documentRef(s.document))).toBe(
        "seed\n",
      );
      peerBox.device = peer;
    },
    beforeRestore: async (s) => {
      if (!peerBox.device) throw new Error("Expected peer device");
      expect(
        await readText(peerBox.device, currentWorld.documentRef(s.document)),
      ).toBe("seed\nrekeyed lost\n");
      if (options.snapshotAfterPeerPull) {
        snapBox.backup = await snapshotDatabase();
      }
    },
  });
  if (!peerBox.device) throw new Error("Expected peer device");
  return {
    ...shared,
    peer: peerBox.device,
    repairedEpoch2Backup: snapBox.backup,
  };
}

export async function queueUnlinkDocument(
  device: Device,
  document: SharedFolderState["document"],
  folder: Folder,
): Promise<void> {
  const note = await heldSummary(device, document);
  await device.sdk.containerContents
    .documentLinks()
    .unlinkDocumentFromContainer({
      mergeDocumentSummary: () => undefined,
      note,
      removedContainerId: folder.id,
      setLinkedContainerIdsForDocument: () => undefined,
    });
}
