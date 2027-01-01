import { afterEach, expect, test } from "bun:test";
import { expectAccess } from "@tearleads/bob-and-alice/harness/expectations";
import { World } from "@tearleads/bob-and-alice/harness/world";
import { hasWaitingEdit, sendRestoredEdits } from "./restoredEdits";
import { sharedFolder } from "./sharedFolder";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

test("an edit refused over a text since replaced is sent once access returns", async () => {
  world = await World.create();
  const { alice, bob, folder, document } = await sharedFolder(world);
  await world.revoke(alice, folder, bob);
  await world.editDocument(alice, document, "replaced\n");
  await world.editDocument(bob, document, "seed\nbob\n");
  expect(hasWaitingEdit(world, document)).toBe(true);
  expect(await sendRestoredEdits(world, document)).toBe(false);
  await expectAccess(world, document);

  await world.shareWithUser(alice, folder, bob);
  expect(await sendRestoredEdits(world, document)).toBe(true);
  expect(hasWaitingEdit(world, document)).toBe(false);
  expect(
    world.model.latestText(document.documentId).split("\n").sort(),
  ).toEqual(["", "bob", "replaced"]);
  await expectAccess(world, document);
}, 60_000);

test("a kept edit that is lost, or never sent, fails the run", async () => {
  world = await World.create();
  const { alice, bob, folder, document, bobDevice } = await sharedFolder(world);
  const { documentId } = document;
  // The device never had this line, as if it had dropped the edit.
  world.refusedEdits.add(bobDevice, documentId, "seed\n", "seed\ndropped\n");
  await expect(sendRestoredEdits(world, document)).rejects.toThrow("dropped");
  world.refusedEdits.forget(bobDevice, documentId);

  await world.revoke(alice, folder, bob);
  await world.editDocument(bob, document, "seed\nbob\n");
  bobDevice.transport.overrideResponses(
    ({ method, path }) =>
      method === "POST" && path === `/documents/${documentId}/sync`,
    () => new Response(null, { status: 503 }),
  );
  await world.shareWithUser(alice, folder, bob);
  await expect(sendRestoredEdits(world, document, 2_000)).rejects.toThrow(
    "bob to send the edit it kept",
  );
}, 60_000);
