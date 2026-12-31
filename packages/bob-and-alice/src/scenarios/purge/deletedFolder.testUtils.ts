import { expect } from "bun:test";
import { db } from "@tearleads/api/test-runtime";
import type { Device } from "../../harness/device";
import { expectAccess } from "../../harness/expectations";
import type { Folder, User, World } from "../../harness/world";
import { signDeletionThatIsNotCarriedOut } from "./signedDeletion.testUtils";

export function firstDevice(user: User): Device {
  const [device] = user.devices;
  if (!device) throw new Error(`${user.name} has no device`);
  return device;
}

/** A new member of `owner`'s organization. */
export async function memberOf(
  world: World,
  owner: User,
  name: string,
): Promise<User> {
  const member = await world.register(name);
  await world.addToOrganization(owner, member);
  return member;
}

/** A new folder of `owner`, shared with a new group that `member` is in. */
export async function folderOfGroup(
  world: World,
  owner: User,
  member: User,
  name: string,
) {
  const folder = await world.createFolder(owner, world.root(owner), name);
  const team = await world.createGroup(owner, "Team");
  await world.addToGroup(owner, team, member);
  await world.shareWithGroup(owner, folder, team, "write");
  return { folder, team };
}

/** Deletes an empty folder on `device`, as the app does. */
export async function deleteFolder(
  device: Device,
  folder: Folder,
): Promise<void> {
  await device.holdFolder(folder.id);
  if (!(await (await device.tree()).deleteContainer(folder.id))) {
    throw device.failure(`could not delete ${folder.name}`);
  }
  await device.idle();
}

/** What `device` tells its user of folders that a key change left out. */
export async function leftOutNotices(device: Device) {
  const queries = device.sdk.containerContents.documentQueries();
  const notices = await queries.listLocalSyncNotices({
    currentOrganizationId: device.organizationId,
  });
  return {
    dismissAll: async () => {
      for (const { id } of notices) await queries.dismissLocalSyncNotice(id);
    },
    messages: notices
      .filter(({ kind }) => kind === "folders_left_out")
      .map(({ message }) => message),
  };
}

/**
 * Makes the API answer that `folder` does not exist, although it was never
 * deleted, as a dishonest server would. Everything but the row that the API goes
 * by stays. Returns the call that brings the folder back as it was.
 */
export async function hideFolder({ id }: Folder): Promise<() => Promise<void>> {
  if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error("expected a folder id");
  const copy = `"hidden_${id.replaceAll("-", "")}"`;
  const run = (statement: string) =>
    db.transaction(async (tx) => {
      // Nothing that refers to the folder goes with it.
      await tx.execute("SET LOCAL session_replication_role = replica");
      await tx.execute(statement);
    });
  const row = `public.containers WHERE id = '${id}'`;
  await db.execute(`CREATE TABLE ${copy} AS SELECT * FROM ${row}`);
  await run(`DELETE FROM ${row}`);
  return async () => {
    await run(`INSERT INTO public.containers SELECT * FROM ${copy}`);
    await db.execute(`DROP TABLE ${copy}`);
  };
}

/**
 * Bob is removed from a group while the server says that one of its folders was
 * deleted, for which Alice has given it a proof. Then the folder is back, with
 * the key that Bob still has. The people called `others` stay in the group.
 * `share` can give the folder to a guest before that.
 */
export async function folderWithBobsKey<Guest>(
  world: World,
  others: readonly string[] = [],
  share?: (alice: User, folder: Folder) => Promise<Guest>,
) {
  const alice = await world.register("alice", { persistent: true });
  const bob = await memberOf(world, alice, "bob");
  const { folder, team } = await folderOfGroup(world, alice, bob, "Hidden");
  for (const name of others) {
    await world.addToGroup(alice, team, await memberOf(world, alice, name));
  }
  const guest = await share?.(alice, folder);
  const document = await world.createDocument(alice, folder, "before");
  await expectAccess(world, document);

  const keyEpoch = await world.keyEpoch(alice, folder);
  await signDeletionThatIsNotCarriedOut(alice, folder);
  const showAgain = await hideFolder(folder);
  await world.removeFromGroup(alice, team, bob);
  await showAgain();
  expect(await world.keyEpoch(alice, folder)).toBe(keyEpoch);
  return { alice, document, folder, guest, keyEpoch, team };
}

const KEY_CHANGE = /^\/containers\/[0-9a-f-]{36}\/rekey$/;

/** The folder keys and document texts that `device` sends during `act`, in order. */
export async function writesOf(
  device: Device,
  act: () => Promise<unknown>,
): Promise<string[]> {
  const before = device.transport.history.length;
  await act();
  return device.transport.history.slice(before).flatMap((exchange) => {
    const { body, path } = exchange;
    if (KEY_CHANGE.test(path)) return [`new folder key ${exchange.status}`];
    const sealed =
      typeof body === "object" && body !== null
        ? Reflect.get(body, "outgoingUpdates")
        : undefined;
    return Array.isArray(sealed) && sealed.length > 0
      ? [`text ${exchange.status}`]
      : [];
  });
}
