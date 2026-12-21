import { afterEach, expect, test } from "bun:test";
import type { Device } from "../harness/device";
import { readDocument } from "../harness/documentReads";
import {
  expectAccess,
  expectNoSecurityIncidents,
} from "../harness/expectations";
import { until } from "../harness/until";
import { World } from "../harness/world";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

async function observeAccess(
  device: Device,
  folderId: string,
  documentId: string,
  level: "read" | "write",
) {
  const tree = await device.tree();
  await until(() => tree.refresh(), `${device.label} ${level} tree refresh`);
  expect(
    tree.getSnapshot().nodes.find((node) => node.id === folderId),
  ).toMatchObject({ effectiveAccessLevel: level });
  // A concurrent tree update may invalidate the first listing generation.
  await until(
    async () =>
      (await device.sdk.containerContents.discoverContainerDocuments(
        folderId,
      )) !== null,
    `${device.label} document discovery after ${level} access`,
  );
  expect(
    (await device.sdk.documents.list())?.rows.find(
      (row) => row.documentId === documentId,
    ),
  ).toMatchObject({ effectiveAccessLevel: level });
}

test.each(["membership", "grant"] as const)(
  "the original writer recovers after a %s downgrade and a refused edit",
  async (change) => {
    world = await World.create();
    const alice = await world.register("alice");
    const bob = await world.register("bob");
    await world.addToOrganization(alice, bob);
    const folder = await world.createFolder(alice, world.root(alice), "Shared");
    const document = await world.createDocument(alice, folder, "v1 alice");
    const readers = await world.createGroup(alice, "Readers");
    const editors = await world.createGroup(alice, "Editors");
    await world.addToGroup(alice, readers, bob);
    await world.addToGroup(alice, editors, bob);
    await world.shareWithGroup(alice, folder, readers, "read");
    await world.shareWithGroup(alice, folder, editors, "write");
    await world.editDocument(bob, document, "v2 bob");
    if (change === "membership") {
      await world.removeFromGroup(alice, editors, bob);
    } else {
      await world.shareWithGroup(alice, folder, editors, "read");
    }
    await world.editDocument(alice, document, "v3 after downgrade");
    await expectAccess(world, document);
    const original = bob.devices[0];
    if (!original) throw new Error("Expected Bob's original device");
    await observeAccess(original, folder.id, document.documentId, "read");
    await world.editDocument(bob, document, "refused read-only edit");
    await world.newDevice(alice);
    await world.newDevice(bob);
    await expectAccess(world, document);

    if (change === "membership") {
      await world.addToGroup(alice, editors, bob);
    } else {
      await world.shareWithGroup(alice, folder, editors, "write");
    }
    await observeAccess(original, folder.id, document.documentId, "write");
    // No fresh database, discarded state, or replacement editor on the actor.
    await world.editDocument(bob, document, "v4 restored writer");
    await expectAccess(world, document);
    await world.editDocument(alice, document, "v5 later remote update");
    await expectAccess(world, document);
    // An empty document is content, not evidence that discovery failed.
    await world.editDocument(alice, document, "");
    await expectAccess(world, document);
    expectNoSecurityIncidents(world);
  },
  180_000,
);

/** Why the note's edits wait on `device`, as its notice reads it. */
async function waitsBecause(device: Device, documentId: string) {
  const waiting = await device.sdk.containerContents
    .documentQueries()
    .listPendingWrites();
  return waiting.find((entry) => entry.remoteId === documentId)
    ?.primaryRefusalCode;
}

// Each text is an edit of the one before, so both people's words are still there
// when the two edits meet.
test.each(["single-folder", "multi-linked", "group-membership"] as const)(
  "a refused edit keeps no newer text away and is sent once its writer may write again (%s)",
  async (mode) => {
    const scene = await World.create();
    world = scene;
    const alice = await scene.register("alice");
    const bob = await scene.register("bob");
    await scene.addToOrganization(alice, bob);
    const folder = await scene.createFolder(alice, scene.root(alice), "Shared");
    const document = await scene.createDocument(alice, folder, "draft");
    if (mode === "multi-linked") {
      // A private co-linked folder that read-only projections intentionally omit
      // from `linkedContainerPublicPaths`.
      const privateFolder = await scene.createFolder(
        alice,
        scene.root(alice),
        "Private",
      );
      await scene.linkDocument(alice, document, privateFolder);
    }
    const editors = await scene.createGroup(alice, "Editors");
    await scene.addToGroup(alice, editors, bob);
    await scene.shareWithGroup(alice, folder, editors, "write");
    if (mode === "group-membership") {
      const readers = await scene.createGroup(alice, "Readers");
      await scene.addToGroup(alice, readers, bob);
      await scene.shareWithGroup(alice, folder, readers, "read");
    }
    await scene.editDocument(bob, document, "start");
    const device = bob.devices[0];
    if (!device) throw new Error("Expected Bob's device");
    // Bob writes while offline, before his device learns of the downgrade.
    const bobStore = await readDocument(device, scene.documentRef(document));
    if (!bobStore) throw new Error("Expected Bob's held editor");
    device.setOnline(false);
    bobStore.updateRuntime(device.sdk.documents.workflowRuntime(folder.id));
    await bobStore.setText("start, Bob was here");
    if (mode === "group-membership") {
      await scene.removeFromGroup(alice, editors, bob);
    } else {
      await scene.shareWithGroup(alice, folder, editors, "read");
    }
    device.setOnline(true);
    bobStore.updateRuntime(device.sdk.documents.workflowRuntime(folder.id));
    await until(
      async () =>
        (await waitsBecause(device, document.documentId)) ===
        "write_access_denied",
      "Bob stores write_access_denied after reconnect",
    );
    await observeAccess(device, folder.id, document.documentId, "read");

    // The second text must arrive on a device that has already stored the refusal.
    for (const added of ["first", "second"]) {
      await scene.editDocument(alice, document, `${added} news. start`);
      const held = scene.documentRef(document);
      await until(async () => {
        const store = await readDocument(device, held);
        const shown = store?.getSnapshot().text ?? "";
        return (
          shown.includes(`${added} news`) && shown.includes("Bob was here")
        );
      }, `Bob sees the ${added} news beside his edit`);
      expect(await waitsBecause(device, document.documentId)).toBe(
        "write_access_denied",
      );
    }

    if (mode === "group-membership") {
      await scene.addToGroup(alice, editors, bob);
    } else {
      await scene.shareWithGroup(alice, folder, editors, "write");
    }
    // Live online restoration must wake the held edit from parent-lane access
    // propagation without requiring a manual container document discovery call.
    const hers = alice.devices[0];
    if (!hers) throw new Error("Expected Alice's device");
    await until(async () => {
      const store = await readDocument(hers, scene.documentRef(document));
      return store?.getSnapshot().text.includes("Bob was here") ?? false;
    }, "Alice sees the edit that had waited");
    // Nothing waits any more.
    await until(
      async () =>
        (await waitsBecause(device, document.documentId)) === undefined,
      "Bob clears the stored refusal once his sync response settles",
    );
    expectNoSecurityIncidents(scene);
  },
  180_000,
);
