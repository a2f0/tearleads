import { afterEach, expect } from "bun:test";
import { listServerAttachmentSlotIds } from "../harness/attachments";
import type { Device } from "../harness/device";
import { readText } from "../harness/documentReads";
import {
  expectAccess,
  expectNoSecurityIncidents,
} from "../harness/expectations";
import type { ObservedRequest } from "../harness/transport";
import { until } from "../harness/until";
import {
  type Folder,
  type Group,
  primary,
  type SharedDocument,
  type User,
  World,
} from "../harness/world";

/** Registers an `afterEach` cleanup hook and hands back a per-test `World` factory. */
export function useScenarioWorld(onCleanup?: () => void): {
  create(options?: Parameters<typeof World.create>[0]): Promise<World>;
} {
  let current: World | null = null;
  afterEach(() => {
    onCleanup?.();
    current?.dispose();
    current = null;
  });
  return {
    async create(options?: Parameters<typeof World.create>[0]): Promise<World> {
      current = await World.create(options);
      return current;
    },
  };
}

export async function registerOrgMembers(
  world: World,
  ownerName: string,
  memberNames: readonly [string],
): Promise<[User, User]>;
export async function registerOrgMembers(
  world: World,
  ownerName: string,
  memberNames: readonly [string, string],
): Promise<[User, User, User]>;
export async function registerOrgMembers(
  world: World,
  ownerName: string,
  memberNames: readonly [string, string, string],
): Promise<[User, User, User, User]>;
export async function registerOrgMembers(
  world: World,
  ownerName: string,
  memberNames: readonly [string, string, string, string],
): Promise<[User, User, User, User, User]>;
export async function registerOrgMembers(
  world: World,
  ownerName: string,
  memberNames: readonly [string, string, string, string, string],
): Promise<[User, User, User, User, User, User]>;
export async function registerOrgMembers(
  world: World,
  ownerName: string,
  memberNames: readonly string[],
): Promise<User[]> {
  const owner = await world.register(ownerName);
  const members: User[] = [];
  for (const name of memberNames) {
    members.push(await world.register(name));
  }
  for (const member of members) {
    await world.addToOrganization(owner, member);
  }
  return [owner, ...members];
}

async function createAndShareFolder(
  world: World,
  alice: User,
  peers: readonly User[],
  beforeShare?: (folder: Folder) => Promise<void>,
): Promise<Folder> {
  const folder = await world.createFolder(alice, world.root(alice), "Shared");
  await beforeShare?.(folder);
  for (const peer of peers) {
    await world.shareWithUser(alice, folder, peer);
  }
  return folder;
}

/** Creates a folder `"Shared"` under Alice's root and shares it with Bob. */
export async function openSharedFolderForBob(world: World): Promise<{
  readonly alice: User;
  readonly bob: User;
  readonly aliceDevice: Device;
  readonly bobDevice: Device;
  readonly folder: Folder;
}> {
  const [alice, bob] = await registerOrgMembers(world, "alice", ["bob"]);
  const folder = await createAndShareFolder(world, alice, [bob]);
  return {
    alice,
    aliceDevice: primary(alice),
    bob,
    bobDevice: primary(bob),
    folder,
  };
}

/** Creates `"Shared"` with an initial document under Alice's root and shares it with Bob. */
export async function openSharedDocumentForBob(
  world: World,
  initialText: string,
): Promise<{
  readonly alice: User;
  readonly bob: User;
  readonly aliceDevice: Device;
  readonly bobDevice: Device;
  readonly folder: Folder;
  readonly document: SharedDocument;
}> {
  const [alice, bob] = await registerOrgMembers(world, "alice", ["bob"]);
  let document: SharedDocument | null = null;
  const folder = await createAndShareFolder(world, alice, [bob], async (f) => {
    document = await world.createDocument(alice, f, initialText);
  });
  if (!document) throw new Error("Expected initial shared document");
  return {
    alice,
    aliceDevice: primary(alice),
    bob,
    bobDevice: primary(bob),
    document,
    folder,
  };
}

/** Creates `"Shared"` under Alice's root and shares it with both Bob and Carol. */
export async function openSharedFolderForBobAndCarol(world: World): Promise<{
  readonly alice: User;
  readonly bob: User;
  readonly carol: User;
  readonly aliceDevice: Device;
  readonly bobDevice: Device;
  readonly carolDevice: Device;
  readonly folder: Folder;
}> {
  const [alice, bob, carol] = await registerOrgMembers(world, "alice", [
    "bob",
    "carol",
  ]);
  const folder = await createAndShareFolder(world, alice, [bob, carol]);
  return {
    alice,
    aliceDevice: primary(alice),
    bob,
    bobDevice: primary(bob),
    carol,
    carolDevice: primary(carol),
    folder,
  };
}

/**
 * Creates `"Shared"` and an initial document under Alice's root, then shares
 * `"Shared"` with both Bob and Carol (preserving create-before-share order).
 */
export async function openSharedDocumentForBobAndCarol(
  world: World,
  initialText: string,
): Promise<{
  readonly alice: User;
  readonly bob: User;
  readonly carol: User;
  readonly aliceDevice: Device;
  readonly bobDevice: Device;
  readonly carolDevice: Device;
  readonly folder: Folder;
  readonly document: SharedDocument;
}> {
  const [alice, bob, carol] = await registerOrgMembers(world, "alice", [
    "bob",
    "carol",
  ]);
  let document: SharedDocument | null = null;
  const folder = await createAndShareFolder(
    world,
    alice,
    [bob, carol],
    async (f) => {
      document = await world.createDocument(alice, f, initialText);
    },
  );
  if (!document) throw new Error("Expected initial shared document");
  return {
    alice,
    aliceDevice: primary(alice),
    bob,
    bobDevice: primary(bob),
    carol,
    carolDevice: primary(carol),
    document,
    folder,
  };
}

/** Creates `"Team"` and `"Handoff"`, links a document in both, and shares both with Bob. */
export async function openLinkedTeamAndHandoffDocument(
  world: World,
  initialText: string,
): Promise<{
  readonly alice: User;
  readonly bob: User;
  readonly aliceDevice: Device;
  readonly bobDevice: Device;
  readonly team: Folder;
  readonly handoff: Folder;
  readonly document: SharedDocument;
}> {
  const [alice, bob] = await registerOrgMembers(world, "alice", ["bob"]);
  const team = await world.createFolder(alice, world.root(alice), "Team");
  const handoff = await world.createFolder(alice, world.root(alice), "Handoff");
  const document = await world.createDocument(alice, team, initialText);
  await world.shareWithUser(alice, team, bob);
  await world.shareWithUser(alice, handoff, bob);
  await world.linkDocument(alice, document, handoff);
  return {
    alice,
    aliceDevice: primary(alice),
    bob,
    bobDevice: primary(bob),
    document,
    handoff,
    team,
  };
}

export async function createNestedFolders3(
  world: World,
  owner: User,
): Promise<readonly [Folder, Folder, Folder]> {
  const a = await world.createFolder(owner, world.root(owner), "a");
  const b = await world.createFolder(owner, a, "b");
  const c = await world.createFolder(owner, b, "c");
  return [a, b, c];
}

export async function createTeamGroup(
  world: World,
  owner: User,
  members: readonly User[],
  name = "Team",
): Promise<Group> {
  const group = await world.createGroup(owner, name);
  for (const member of members) {
    await world.addToGroup(owner, group, member);
  }
  return group;
}

export function epochsOf(
  current: World,
  actor: User,
  path: readonly Folder[],
): Promise<number[]> {
  return Promise.all(path.map((folder) => current.keyEpoch(actor, folder)));
}

export async function detachAttachmentAndWait(
  device: Device,
  store: { removeAttachment(slotId: string): void },
  documentId: string,
  slotId: string,
  label: string,
): Promise<void> {
  store.removeAttachment(slotId);
  await until(
    async () =>
      !(await listServerAttachmentSlotIds(device, documentId)).includes(slotId),
    label,
  );
  await device.idle();
}

export async function runConcurrentGrantRaceScenario(options: {
  readonly world: World;
  readonly operation: "share" | "revoke";
  readonly grantRevokedSubject: (params: {
    readonly alice: User;
    readonly bob: User;
    readonly folder: Folder;
  }) => Promise<{
    readonly revokedSubject: Group | User;
    readonly matchesOperation: (request: ObservedRequest) => boolean;
  }>;
}): Promise<void> {
  const { world, operation, grantRevokedSubject } = options;
  const [alice, bob, carol] = await registerOrgMembers(world, "alice", [
    "bob",
    "carol",
  ]);
  const folder = await world.createFolder(alice, world.root(alice), "Shared");
  const document = await world.createDocument(alice, folder, "before revoke");
  const { revokedSubject, matchesOperation } = await grantRevokedSubject({
    alice,
    bob,
    folder,
  });
  await expectAccess(world, document);
  const original = primary(alice);
  const removed = primary(bob);
  const other = await world.newDevice(alice);
  await other.holdFolder(folder.id);
  const beforeMutation = original.transport.history.length;
  const held = original.transport.hold("before-request", matchesOperation);
  const mutation = (
    operation === "share"
      ? world.shareWithUser(alice, folder, carol)
      : world.revoke(alice, folder, revokedSubject)
  ).then(
    () => ({ ok: true }),
    (error) => ({ ok: false, error }),
  );
  await held.wait();
  if (operation === "share") {
    await world.revoke(alice, folder, revokedSubject, other);
    await world.editDocument(
      alice,
      document,
      "after revoke before share",
      other,
    );
    expect(await readText(removed, world.documentRef(document))).toBe(
      "before revoke",
    );
  } else {
    await world.shareWithUser(alice, folder, carol, other);
  }
  held.release();
  expect(await mutation).toEqual({ ok: true });
  expect((await held.wait()).status).toBe(409);
  expect(
    original.transport.history
      .slice(beforeMutation)
      .filter(matchesOperation)
      .map(({ status }) => status),
  ).toEqual([409, 200]);
  await world.editDocument(carol, document, "carol after raced share");
  await world.newDevice(bob);
  await world.newDevice(carol);
  await expectAccess(world, document);
  expectNoSecurityIncidents(world);
}
