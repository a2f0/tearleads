import { afterEach, expect, test } from "bun:test";
import type { ContainerNode } from "@tearleads/client-sdk";
import type { Device } from "../harness/device";
import {
  hasUnsentEdit,
  readDocument,
  readText,
} from "../harness/documentReads";
import {
  expectAccess,
  expectNoSecurityIncidents,
} from "../harness/expectations";
import { until } from "../harness/until";
import { type Folder, heldSummary, primary, World } from "../harness/world";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

function levels(
  nodes: readonly ContainerNode[],
  folders: readonly Folder[],
): (string | null)[] {
  return folders.map(({ id }) => {
    const node = nodes.find((candidate) => candidate.id === id);
    return node ? `${node.name}: ${node.effectiveAccessLevel}` : null;
  });
}

/** What `device` shows of `folders` after one look: each name and level. */
async function shown(device: Device, folders: readonly Folder[]) {
  const tree = await device.tree();
  await tree.refresh();
  await device.idle();
  await tree.refreshLocalContainers();
  return levels(tree.getSnapshot().nodes, folders);
}

async function expectShown(
  device: Device,
  folders: readonly Folder[],
  expected: readonly (string | null)[],
  when: string,
) {
  let last: readonly (string | null)[] = [];
  await until(async () => {
    last = await shown(device, folders);
    return JSON.stringify(last) === JSON.stringify(expected);
  }, `${device.label} ${when}`).catch(() => undefined);
  expect({ shown: last, when }).toEqual({ shown: [...expected], when });
}

// The server sends no mark when access comes back, so a device that has seen the
// removal can only find out from the signed state of each folder.
test("folders that a device saw removed come back, whatever changed meanwhile", async () => {
  world = await World.create();
  const alice = await world.register("alice");
  const bob = await world.register("bob", { persistent: true });
  await world.addToOrganization(alice, bob);
  const hers = world.root(alice);

  // Bob reaches this one through two groups, and gets only one of them back.
  const plans = await world.createFolder(alice, hers, "Plans");
  const plan = await world.createDocument(alice, plans, "plan 1");
  const memo = await world.createDocument(alice, plans, "memo 1");
  await (await primary(alice).tree()).setContainerIcon(plans.id, "lucide:star");
  const editors = await world.createGroup(alice, "Editors");
  const readers = await world.createGroup(alice, "Readers");
  await world.shareWithGroup(alice, plans, editors, "write");
  await world.shareWithGroup(alice, plans, readers, "read");
  await world.addToGroup(alice, editors, bob);
  await world.addToGroup(alice, readers, bob);

  // This one is his by name, in a folder that he cannot see.
  const cabinet = await world.createFolder(alice, hers, "Cabinet");
  const archive = await world.createFolder(alice, hers, "Archive");
  const letters = await world.createFolder(alice, cabinet, "Letters");
  const drafts = await world.createFolder(alice, letters, "Drafts");
  const letter = await world.createDocument(alice, letters, "letter 1");
  const draft = await world.createDocument(alice, drafts, "draft 1");
  await world.shareWithUser(alice, letters, bob);

  const all = [plans, letters, drafts];
  let his = primary(bob);
  await expectShown(
    his,
    all,
    ["Plans: write", "Letters: write", "Drafts: write"],
    "before",
  );
  for (const document of [plan, memo, letter, draft])
    await expectAccess(world, document);
  const before = await heldSummary(his, memo);
  expect(before).toMatchObject({ containerId: plans.id, title: "memo 1" });

  const nameId = (await his.tree())
    .getSnapshot()
    .nodes.find(({ id }) => id === letters.id)?.metadataDocumentId;
  if (!nameId) throw new Error("Expected the name document of Letters");

  // An edit from before the removal, which the device could not send.
  const editor = await readDocument(his, world.documentRef(letter));
  if (!editor) throw new Error("Expected Bob's editor");
  his.setOnline(false);
  editor.updateRuntime(his.sdk.documents.workflowRuntime(letters.id));
  await editor.setText("letter 1, with Bob's unsent edit");
  expect(await hasUnsentEdit(his, letter.documentId)).toBe(true);

  await world.removeFromGroup(alice, editors, bob);
  await world.removeFromGroup(alice, readers, bob);
  await world.revoke(alice, letters, bob);
  his.setOnline(true);
  editor.updateRuntime(his.sdk.documents.workflowRuntime(letters.id));
  await expectShown(his, all, [null, null, null], "in the gap");
  expect(await hasUnsentEdit(his, letter.documentId)).toBe(true);

  await world.editDocument(alice, plan, "plan 2");
  await world.editDocument(alice, draft, "draft 2");
  await world.moveFolder(alice, letters, archive);
  await (await primary(alice).tree()).renameContainer(letters.id, "Old mail");
  await primary(alice).idle();

  // The new name is late. Until it comes the folder has its old one, and closing
  // the app in between does not lose the new one.
  let late = true;
  his.transport.overrideResponses(
    ({ path }) => late && path === `/documents/${nameId}/sync`,
    () => new Response("Unavailable", { status: 503 }),
  );

  await world.addToGroup(alice, readers, bob);
  await world.shareWithUser(alice, letters, bob);
  await expectShown(
    his,
    all,
    ["Plans: read", "Letters: write", "Drafts: write"],
    "after access came back",
  );
  his.setOnline(false);
  late = false;
  his = await world.reloadDevice(bob, his);
  const returned = ["Plans: read", "Old mail: write", "Drafts: write"];
  await expectShown(his, all, returned, "with the new name");

  // His edit goes out by itself, under the key of today: a new device opens it.
  const edited = "letter 1, with Bob's unsent edit";
  await until(async () => {
    await shown(his, [letters]);
    return !(await hasUnsentEdit(his, letter.documentId));
  }, "Bob's edit to be sent");
  world.model.edit(letter.documentId, bob.userId, edited);

  // Names and text are on the device, also those that nobody has changed or sent
  // again: an offline reload shows them.
  his = await world.reloadDevice(bob, his, false);
  const tree = await his.tree();
  await tree.refreshLocalContainers();
  const { nodes } = tree.getSnapshot();
  expect(levels(nodes, all)).toEqual(returned);
  expect(nodes.find(({ id }) => id === plans.id)?.icon).toBe("lucide:star");
  expect(await heldSummary(his, memo)).toMatchObject({
    containerId: plans.id,
    title: "memo 1",
  });
  expect(await readText(his, world.documentRef(memo))).toBe("memo 1");
  his = await world.reloadDevice(bob, his);
  await world.newDevice(alice);
  await world.newDevice(bob);
  for (const document of [plan, memo, letter, draft])
    await expectAccess(world, document);
  await world.editDocument(bob, draft, "draft 3 by Bob");
  await expectAccess(world, draft);
  expectNoSecurityIncidents(world);
}, 180_000);

test("a folder of another organization comes back after a removal", async () => {
  world = await World.create();
  const alice = await world.register("alice");
  const bob = await world.register("bob");
  const his = primary(bob);
  const own = his.organizationId;
  // A folder can only be shared with a member. He goes on working in his own.
  await world.addToOrganization(alice, bob);
  his.enterOrganization(own);
  const folder = await world.createFolder(alice, world.root(alice), "Guests");
  const note = await world.createDocument(alice, folder, "for guests");
  await world.shareWithUser(alice, folder, bob);
  await expectShown(his, [folder], ["Guests: write"], "before");
  await world.revoke(alice, folder, bob);
  await expectShown(his, [folder], [null], "in the gap");
  await world.shareWithUser(alice, folder, bob);
  await expectShown(his, [folder], ["Guests: write"], "after");
  await expectAccess(world, note);
  expectNoSecurityIncidents(world);
}, 120_000);
