import { afterEach, expect, test } from "bun:test";
import { deriveOrganizationMetadataContainerSystemSlot } from "@tearleads/crypto";
import type { Device } from "../harness/device";
import {
  expectAccess,
  expectNoSecurityIncidents,
} from "../harness/expectations";
import type { ObservedRequest } from "../harness/transport";
import { until } from "../harness/until";
import { type User, World } from "../harness/world";

const FOLDER_READS = "/containers/writer-projections/query";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

/**
 * Keeps `device`'s organization directory as it is until `restore` runs or the
 * device commits a group change.
 */
function holdDirectory(device: Device): { restore: () => void } {
  let held = true;
  device.transport.overrideResponses(
    (request) => {
      if (request.path.endsWith("/policy-commit")) held = false;
      return held && request.path.includes("/read-model");
    },
    () => new Response("directory held", { status: 503 }),
  );
  return {
    restore: () => {
      held = false;
    },
  };
}

/**
 * Keeps `device`'s folders as they are until `release` runs: whatever reads one
 * waits that long for the API, background sync included.
 */
function holdFolderReads(device: Device): { release: () => void } {
  const held = Promise.withResolvers<void>();
  device.transport.rewriteRequests(
    (request) => request.path.endsWith(FOLDER_READS),
    async (body) => {
      await held.promise;
      return body;
    },
  );
  return { release: () => held.resolve() };
}

/** Who reads `folderId`: sync, which asks for its name too, or an operation. */
function folderReader(
  { body, path }: ObservedRequest,
  folderId: string,
): "sync" | "operation" | null {
  const read = body as {
    containerIds?: string[];
    includeMetadataDocument?: boolean;
  } | null;
  if (!path.endsWith(FOLDER_READS) || !read?.containerIds?.includes(folderId))
    return null;
  return read.includeMetadataDocument ? "sync" : "operation";
}

/** The folder whose key seals the group names, once `device` has read it. */
async function readGroupNameFolder(device: Device): Promise<string> {
  const { organizationId } = device;
  const slot = await deriveOrganizationMetadataContainerSystemSlot({
    organizationId,
  });
  let folderId: string | undefined;
  await until(async () => {
    const listed = await device.engine.dispatch({ method: "listContainers" });
    if (listed.kind !== "containers") return false;
    folderId = listed.containers.find((it) => it.systemSlot === slot)?.id;
    return device.transport.history.some(
      (request) =>
        folderId !== undefined &&
        request.status === 200 &&
        folderReader(request, folderId) === "sync",
    );
  }, `${device.label} to read the folder of the group names`);
  if (!folderId) throw device.failure("has no folder for the group names");
  await device.idle();
  return folderId;
}

/** The key that `folderId` has now, as the API serves it. */
async function currentFolderKey(device: Device, folderId: string) {
  const response = await fetch(`${device.apiOrigin}${FOLDER_READS}`, {
    body: JSON.stringify({ containerIds: [folderId] }),
    headers: {
      authorization: `Bearer ${device.sdk.session.authToken}`,
      "content-type": "application/json",
    },
    method: "POST",
  });
  expect(response.status).toBe(200);
  const answer = (await response.json()) as {
    results: {
      projection?: { containerKeks: { containerKeyEpochId: string }[] };
    }[];
  };
  const key = answer.results[0]?.projection?.containerKeks.at(-1);
  if (!key?.containerKeyEpochId) throw new Error(`No key for ${folderId}`);
  return key.containerKeyEpochId;
}

/** The folder key that `device` sealed the name of its last new group with. */
function keyOfNewGroupName(device: Device): string {
  const created = device.transport.history.findLast(
    ({ method, path, status }) =>
      method === "POST" && path.endsWith("/groups") && status === 200,
  );
  const sent = created?.body as {
    initialGroupPolicy: { encryptedPayload: { ciphertext: string } };
  } | null;
  if (!sent) throw device.failure("has not created a group");
  return JSON.parse(atob(sent.initialGroupPolicy.encryptedPayload.ciphertext))
    .containerKeyEpochId;
}

/** Alice's organization with a new user per name, each in her Editors group. */
async function organizationWithEditors(
  current: World,
  names: ReadonlyArray<string>,
) {
  const alice = await current.register("alice");
  const editors = await current.createGroup(alice, "Editors");
  const members: User[] = [];
  for (const name of names) {
    const member = await current.register(name);
    await current.addToOrganization(alice, member);
    await current.addToGroup(alice, editors, member);
    members.push(member);
  }
  return { alice, editors, members };
}

// Two of Alice's devices change one organization. The second has not heard
// what the first did, so it starts from a directory that is out of date.
test("a device with an old directory catches up with a changed group", async () => {
  world = await World.create();
  const { alice, editors, members } = await organizationWithEditors(world, [
    "bob",
    "carol",
  ]);
  const root = world.root(alice);
  const first = await world.createFolder(alice, root, "First");
  const second = await world.createFolder(alice, root, "Second");
  const document = await world.createDocument(alice, second, "for editors");
  const behind = await world.newDevice(alice);
  await world.shareWithGroup(alice, first, editors, "write", behind);

  // It still holds the group's policy from before Carol left, and shares with
  // the group as it now stands.
  const carol = members[1];
  if (!carol) throw new Error("Carol did not register");
  const directory = holdDirectory(behind);
  await world.removeFromGroup(alice, editors, carol);
  directory.restore();
  await world.shareWithGroup(alice, second, editors, "write", behind);

  await expectAccess(world, document);
  expectNoSecurityIncidents(world);
}, 180_000);

test("a device that has not heard of a new admin removes them from a group", async () => {
  world = await World.create();
  const { alice, editors, members } = await organizationWithEditors(world, [
    "bob",
  ]);
  const bob = members[0];
  if (!bob) throw new Error("Bob did not register");
  const behind = await world.newDevice(alice);
  const known = await behind.sdk.organizations.loadDirectoryAndGroups();
  const admins = known?.groups.find((group) => group.name === "Admins");
  if (!admins) throw new Error("Alice has no Admins group");
  world.model.addGroup(admins.groupId, [alice.userId]);

  // Bob stays an admin, so the directory's key is still wrapped to him.
  holdDirectory(behind);
  await world.addToGroup(alice, { id: admins.groupId, name: "Admins" }, bob);
  await world.removeFromGroup(alice, editors, bob, behind);
  expectNoSecurityIncidents(world);
}, 180_000);

// Whoever leaves keeps the keys from before, so the name may only be sealed with
// the key from after. The person who typed it should not notice.
test("a new group is created while people leave the organization", async () => {
  world = await World.create();
  const alice = await world.register("alice");
  const bob = await world.register("bob");
  const carol = await world.register("carol");
  await world.addToOrganization(alice, bob);
  await world.addToOrganization(alice, carol);
  const behind = await world.newDevice(alice);
  const known = await behind.sdk.organizations.loadDirectoryAndGroups();
  const id = known?.memberGroupId;
  if (!id) throw new Error("Alice has no Members group");
  world.model.addGroup(id, [alice.userId, bob.userId, carol.userId]);
  const folderId = await readGroupNameFolder(behind);

  // The device still has the folder from before Bob left, whatever its sync does
  // meanwhile. It finds that out from the directory and reads the folder again,
  // which Carol has left by then as well.
  const folders = holdFolderReads(behind);
  await world.removeFromGroup(alice, { id, name: "Members" }, bob);
  const read = behind.transport.hold(
    "before-request",
    (request) => folderReader(request, folderId) === "operation",
  );
  const created = behind.sdk.organizations.createGroup("Family Care");
  await read.wait({ during: created });
  await world.removeFromGroup(alice, { id, name: "Members" }, carol);
  read.release();
  folders.release();

  expect((await created).name).toBe("Family Care");
  const [first] = alice.devices;
  if (!first) throw new Error("Alice has no device");
  expect(keyOfNewGroupName(behind)).toBe(
    await currentFolderKey(first, folderId),
  );
  expectNoSecurityIncidents(world);
}, 180_000);
