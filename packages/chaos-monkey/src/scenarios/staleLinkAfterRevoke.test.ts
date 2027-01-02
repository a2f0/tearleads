import { afterEach, expect, test } from "bun:test";
import {
  attachAndBind,
  readAttachmentText,
} from "@tearleads/bob-and-alice/harness/attachments";
import type { Device } from "@tearleads/bob-and-alice/harness/device";
import {
  readDocument,
  readText,
} from "@tearleads/bob-and-alice/harness/documentReads";
import {
  expectAccess,
  expectNoSecurityIncidents,
} from "@tearleads/bob-and-alice/harness/expectations";
import { servedDocument } from "@tearleads/bob-and-alice/harness/servedState";
import {
  type SharedDocument,
  type User,
  World,
} from "@tearleads/bob-and-alice/harness/world";
import { sharedFolder } from "../harness/sharedFolder";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

/** Alice's "Aux" folder, shared with Carol, who is new to the organization. */
async function auxFolderForCarol(world: World, alice: User) {
  const aux = await world.createFolder(alice, world.root(alice), "Aux");
  const carol = await world.register("carol");
  await world.addToOrganization(alice, carol);
  await world.shareWithUser(alice, aux, carol);
  const carolDevice = carol.devices[0];
  if (!carolDevice) throw new Error("Expected Carol's device");
  return { aux, carolDevice };
}

/** The epoch of the document's content key, and whether it must be renewed. */
async function expectContentKey(
  device: Device,
  { documentId }: SharedDocument,
  expected: { readonly epoch: number; readonly stale?: true },
): Promise<void> {
  const projection = await servedDocument(device, documentId);
  expect(projection?.contentKeyBundleStale).toBe(expected.stale);
  expect(projection?.contentKeyBundle.contentKeyEpoch).toBe(expected.epoch);
}

// After revoking a collaborator rotates a folder's KEK, an unedited document in
// that folder has `contentKeyBundleStale: true`. Linking it into another folder
// heals the stale bundle in-flight (`epoch 1 -> 2` with signed bundle,
// predecessor bridge, and sealed keyring), shares it cleanly to the new
// folder's members with zero security incidents, and keeps post-heal writes
// unreadable by the revoked user.
test("linking an unedited document in a revoke-rotated folder heals its stale bundle cleanly", async () => {
  world = await World.create();
  const { alice, bob, folder, document, aliceDevice } =
    await sharedFolder(world);
  const { aux, carolDevice } = await auxFolderForCarol(world, alice);

  await world.revoke(alice, folder, bob);
  await expectContentKey(aliceDevice, document, { epoch: 1, stale: true });

  await world.linkDocument(alice, document, aux);

  await expectContentKey(aliceDevice, document, { epoch: 2 });

  expect(await readText(carolDevice, world.documentRef(document))).toBe(
    "seed\n",
  );

  // Post-heal edits land under epoch 2: Carol sees them, revoked Bob does not.
  await world.editDocument(alice, document, "seed\nafter stale link\n");
  expect(await readText(carolDevice, world.documentRef(document))).toBe(
    "seed\nafter stale link\n",
  );
  await expectAccess(world, document);
  expectNoSecurityIncidents(world);
}, 120_000);

// Unlinking a stale-bundle document out of a revoke-rotated folder while it
// remains linked to another folder also heals cleanly (`epoch 1 -> 2`) with
// zero security incidents.
test("unlinking a stale-bundle document from a revoke-rotated folder heals cleanly", async () => {
  world = await World.create();
  const { alice, bob, folder, document, aliceDevice } =
    await sharedFolder(world);
  const { aux, carolDevice } = await auxFolderForCarol(world, alice);

  // Link into `Aux` first while healthy, then revoke Bob on `Shared` so the
  // document's bundle becomes stale across its linked folders, then unlink
  // `Shared` without editing first.
  await world.linkDocument(alice, document, aux);
  await world.revoke(alice, folder, bob);
  await expectContentKey(aliceDevice, document, { epoch: 1, stale: true });

  await world.unlinkDocument(alice, document, folder);

  await expectContentKey(aliceDevice, document, { epoch: 2 });

  await world.editDocument(alice, document, "seed\nafter stale unlink\n");
  expect(await readText(carolDevice, world.documentRef(document))).toBe(
    "seed\nafter stale unlink\n",
  );
  await expectAccess(world, document);
  expectNoSecurityIncidents(world);
}, 120_000);

// Same stale-bundle heal when the unedited document also holds an active
// attachment: linking rewraps the attachment blob to the post-revocation
// folder KEK and the newly linked folder KEK alongside healing the document
// content-key bundle.
test("linking a stale-bundle document with an active attachment rewraps the attachment cleanly", async () => {
  world = await World.create();
  const { alice, bob, folder, document, aliceDevice } =
    await sharedFolder(world);
  const aliceStore = await readDocument(
    aliceDevice,
    world.documentRef(document),
  );
  if (!aliceStore) throw aliceDevice.failure("cannot open document");
  await attachAndBind(
    aliceDevice,
    aliceStore,
    document.documentId,
    "plan.txt",
    "q4 roadmap",
  );

  const { aux, carolDevice } = await auxFolderForCarol(world, alice);

  await world.revoke(alice, folder, bob);
  await world.linkDocument(alice, document, aux);

  expect(await readText(carolDevice, world.documentRef(document))).toBe(
    "seed\n",
  );
  expect(
    await readAttachmentText(carolDevice, world, document, "plan.txt"),
  ).toBe("q4 roadmap");

  await expectAccess(world, document);
  expectNoSecurityIncidents(world);
}, 120_000);
