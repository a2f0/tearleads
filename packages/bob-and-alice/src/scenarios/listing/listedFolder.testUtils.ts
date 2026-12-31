import type { ContainerNode } from "@tearleads/client-sdk";
import { deriveOrganizationTrashSystemSlot } from "@tearleads/crypto";
import { isPlainObject } from "@tearleads/validators/isPlainObject";
import type { Device } from "../../harness/device";
import type { ObservedRequest } from "../../harness/transport";
import type { Folder, User, World } from "../../harness/world";

export type SystemSlot = NonNullable<ContainerNode["systemSlot"]>;

// The app derives this slot from a key the server never sees. The server still
// knows its value, because it stores and lists the folder that has it.
const CONTACTS_SLOT: SystemSlot =
  "sys_v1_ccccccccccccccccccccccccccccccccccccccccccc";

const LISTING_PATH = "/containers/parent-lanes/query";

/** The fields of a listed folder that no signature covers. */
interface ListedFolder {
  readonly id: string;
  metadataDocumentId?: string | null;
  systemSlot?: string | null;
}

function isListedFolder(value: unknown): value is ListedFolder {
  return isPlainObject(value) && typeof Reflect.get(value, "id") === "string";
}

function readField(value: unknown, name: string): unknown {
  return isPlainObject(value) ? Reflect.get(value, name) : undefined;
}

/** The folders that the answer to a listing holds, in all of its pages. */
function listedFolders(body: unknown): ListedFolder[] {
  const results = readField(body, "results");
  return (Array.isArray(results) ? results : []).flatMap((lane) => {
    const items = readField(readField(lane, "page"), "items");
    return Array.isArray(items) ? items.filter(isListedFolder) : [];
  });
}

/** Whether `request` asks what is new in `folderId` since an earlier listing. */
export function asksWhatIsNewIn(
  { body, path }: ObservedRequest,
  folderId: string,
): boolean {
  const lanes = readField(body, "lanes");
  return (
    path === LISTING_PATH &&
    Array.isArray(lanes) &&
    lanes.some(
      (lane) =>
        readField(lane, "parentId") === folderId &&
        isPlainObject(readField(lane, "watermark")),
    )
  );
}

/**
 * Lets `edit` change every folder `device` is listed from now on. It returns
 * true for a folder it changed. The result says how many it changed so far, so
 * that a scenario can tell a refused lie from one that never arrived.
 */
export function editListedFolders(
  device: Device,
  edit: (folder: ListedFolder) => boolean,
): () => number {
  let edited = 0;
  device.transport.rewriteResponses(
    ({ path }) => path === LISTING_PATH,
    (body) => {
      edited += listedFolders(body).filter(edit).length;
      return body;
    },
  );
  return () => edited;
}

/** Alice and Bob in Alice's organization, and the device Bob uses. */
export async function aliceWithBob(
  world: World,
): Promise<{ alice: User; bob: User; bobDevice: Device }> {
  const alice = await world.register("alice");
  const bob = await world.register("bob");
  const bobDevice = bob.devices[0];
  if (!bobDevice) throw new Error("bob has no device");
  await world.addToOrganization(alice, bob);
  return { alice, bob, bobDevice };
}

/** Alice has a folder "Private", and one that Bob can read and has on his device. */
export async function privateAndSharedFolder(world: World) {
  const { alice, bob, bobDevice } = await aliceWithBob(world);
  const root = world.root(alice);
  const target = await world.createFolder(alice, root, "Private");
  const shared = await world.createFolder(alice, root, "Shared with Bob");
  await world.shareWithUser(alice, shared, bob);
  await bobDevice.holdFolder(shared.id);
  return { alice, bob, root, shared, target };
}

/** Moves `slot` from the folder that has it to `pretender` in the listing. */
export function listSlotOn(
  device: Device,
  slot: SystemSlot,
  pretender: string,
): () => number {
  return editListedFolders(device, (folder) => {
    if (folder.id === pretender) folder.systemSlot = slot;
    else if (folder.systemSlot === slot) folder.systemSlot = null;
    else return false;
    return true;
  });
}

function firstDeviceOf(user: User): Device {
  const device = user.devices[0];
  if (!device) throw new Error(`${user.name} has no device`);
  return device;
}

/** Looks up or ensures a system folder on `device` by `slot`. */
export async function ensureSystemFolder(
  device: Device,
  slot: SystemSlot,
  name: string,
): Promise<string> {
  const folder = await (await device.tree()).ensureSystemContainer(slot, name);
  if (!folder) throw device.failure(`could not find ${name}`);
  return folder.id;
}

/** Alice's account with a system folder, and a folder she shares with Bob. */
export async function shareFolderWithSystemSlot(
  actual: World,
  name: "Contacts" | "Trash",
): Promise<{
  alice: User;
  bobDevice: Device;
  shared: Folder;
  signed: string;
  slot: SystemSlot;
}> {
  const { alice, bob, bobDevice } = await aliceWithBob(actual);
  const device = firstDeviceOf(alice);
  const slot =
    name === "Contacts"
      ? CONTACTS_SLOT
      : deriveOrganizationTrashSystemSlot(device.organizationId);
  const signed = await ensureSystemFolder(device, slot, name);
  await device.idle();
  const root = actual.root(alice);
  actual.model.addContainer({ containerId: signed, parentId: root.id });
  const shared = await actual.createFolder(alice, root, "Shared with Bob");
  await actual.shareWithUser(alice, shared, bob);
  return { alice, bobDevice, shared, signed, slot };
}
