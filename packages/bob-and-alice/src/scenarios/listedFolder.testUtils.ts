import type { ContainerNode } from "@tearleads/client-sdk";
import { isPlainObject } from "@tearleads/validators/isPlainObject";
import type { Device } from "../harness/device";
import type { User, World } from "../harness/world";

export type SystemSlot = NonNullable<ContainerNode["systemSlot"]>;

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
