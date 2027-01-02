import type { AccessLevel, AccessModel } from "./accessModel";
import type { Device, DeviceKeys } from "./device";
import { unsentChanges } from "./documentReads";
import {
  setEngineSyncOnline,
  waitForEngineIdle,
} from "./engineDeviceSyncControl";
import { agreeToMoves } from "./heldPlaces";
import { PREPARING_ERROR, PREPARING_WAIT_MS } from "./preparingServer";
import { trace } from "./trace";
import type {
  Folder,
  Group,
  SharedDocument,
  User,
  WorldOptions,
} from "./worldTypes";

interface ModelOwner {
  readonly model: AccessModel;
  readonly options: WorldOptions;
}

export function primary(user: User): Device {
  const device = user.devices[0];
  if (!device) throw new Error(`${user.name} has no device`);
  return device;
}

/** A user with the install that registered them. */
export function newUser(name: string, device: Device, keys: DeviceKeys): User {
  const { userId } = device;
  return { devices: [device], keys, name, removedDevices: [], userId };
}

/** Every install that `user` has had and that may still run. */
export function installsOf(user: User): readonly Device[] {
  return [...user.devices, ...user.removedDevices.map(({ device }) => device)];
}

export async function heldSummary(device: Device, document: SharedDocument) {
  const localId = await device.sdk.documents.findLocalIdByDocumentId(
    document.documentId,
  );
  const note = (await device.sdk.documents.list())?.rows.find(
    (row) => row.id === localId,
  );
  if (!note) throw new Error(`${device.label} does not hold the document`);
  return note;
}

function batchIdleTimeoutMs(count: number): number {
  return Math.max(20_000, count * 4_000);
}

/** Creates several sibling folders on `actor`'s device and settles once. */
export async function createFoldersBatch(
  world: ModelOwner,
  actor: User,
  parent: Folder,
  names: readonly string[],
): Promise<Folder[]> {
  trace("createFoldersBatch");
  const device = primary(actor);
  const tree = await device.tree();
  const created: Folder[] = [];
  for (const name of names) {
    const folder = await tree.createChild(parent.id, name);
    if (!folder) throw device.failure(`could not create ${name}`);
    created.push({ id: folder.id, name });
  }
  await device.idle(batchIdleTimeoutMs(names.length));
  for (const { id } of created) {
    await requireWriteReachedApi(world, device, id, "create");
  }
  for (const folder of created) {
    world.model.addContainer({ containerId: folder.id, parentId: parent.id });
  }
  return created;
}

/** How a user names `group` to the SDK: as their device shows it. */
export function asShown(group: Group) {
  return { expectedGroupName: group.name, groupId: group.id };
}

/** Links `document` into every folder in `folders` and settles once. */
export async function linkDocumentToFoldersBatch(
  world: ModelOwner,
  actor: User,
  document: SharedDocument,
  folders: readonly Folder[],
  device: Device = primary(actor),
): Promise<void> {
  if (folders.length === 0) return;
  trace("linkDocumentToFoldersBatch");
  // Hold the engine offline while queuing sibling links so an earlier link
  // intent is not already in flight when the next target folder is added.
  await device.idle();
  const note = await heldSummary(device, document);
  const links = device.sdk.containerContents.documentLinks();
  await setEngineSyncOnline(device.engine, false);
  try {
    for (const folder of folders) {
      const linked = await links.linkDocumentToContainer({
        mergeDocumentSummary: () => undefined,
        note,
        setLinkedContainerIdsForDocument: () => undefined,
        targetContainerId: folder.id,
      });
      if (!linked) throw device.failure(`could not link into ${folder.name}`);
    }
  } finally {
    await setEngineSyncOnline(
      device.engine,
      device.sdk.network.online && device.sdk.session.syncEnabled,
    );
  }
  await device.idle(batchIdleTimeoutMs(folders.length));
  await requireWriteReachedApi(world, device, document.documentId, "link");
  for (const folder of folders) {
    world.model.linkDocument(document.documentId, folder.id);
  }
}

/** Shares every folder in `folders` with `group` and settles once. */
export async function shareFoldersWithGroupBatch(
  world: ModelOwner,
  actor: User,
  folders: readonly Folder[],
  group: Group,
  level: AccessLevel,
  device: Device = primary(actor),
): Promise<void> {
  if (folders.length === 0) return;
  trace("shareFoldersWithGroupBatch");
  const tree = await device.tree();
  for (const folder of folders) {
    await device.holdFolder(folder.id);
    const shared = await tree.shareWithGroup(folder.id, group.id, level, {
      expectedGroupName: group.name,
    });
    if (!shared) throw device.failure(`could not share with ${group.name}`);
  }
  await device.idle(batchIdleTimeoutMs(folders.length));
  for (const folder of folders) {
    world.model.grant(folder.id, { kind: "group", id: group.id }, level);
  }
}

/** Org mutations refresh the verified directory, as the org manager does. */
export async function settleOrganizationMutation(
  device: Device,
): Promise<void> {
  await device.idle();
  await device.sdk.organizations.loadDirectoryAndGroupsAfterMutation();
}

/**
 * A write the actor may make settles with nothing of it left queued. One
 * that is still queued once the device is idle never reached the API: it
 * was refused, it waits to be tried again, or it is too large for one request
 * and is never sent. A new folder has no remote id while its name is queued, but
 * `objectId` is its local id too.
 *
 * A change that waits only because the server is still preparing is on its way,
 * also once the device shows that as its failure. So it gets `timeoutMs`, unless
 * the device goes offline. The same holds for one that asks its user about a move,
 * if the users of `world` agree to those.
 */
export async function requireWriteReachedApi(
  world: ModelOwner,
  device: Device,
  objectId: string,
  write: "create" | "edit" | "link" | "move" | "unlink",
  timeoutMs = 20_000,
): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const queued = await unsentChanges(device, objectId);
    if (queued.length === 0) return;
    const isOnline =
      device.sdk.network.online && device.sdk.session.syncEnabled;
    const isAgreed =
      isOnline &&
      world.options.agreesToMoves === true &&
      (await agreeToMoves(world.model, device, queued));
    const changes = queued.flatMap(({ operations }) => operations);
    const errors = changes.flatMap(({ lastError, lastTryError }) =>
      [lastError, lastTryError].flatMap((error) => error ?? []),
    );
    const isPreparing =
      isOnline &&
      changes.every(
        ({ lastError, refusalCode, status }) =>
          lastError !== null || (!refusalCode && status !== "blocked"),
      ) &&
      errors.length > 0 &&
      errors.every((error) => error.includes(PREPARING_ERROR));
    if (!(isAgreed || isPreparing) || performance.now() > deadline) {
      throw device.failure(`${write} did not reach the API`);
    }
    await Bun.sleep(PREPARING_WAIT_MS);
    // What is queued then says whether the change arrived in that time.
    const left = Math.max(PREPARING_WAIT_MS, deadline - performance.now());
    await waitForEngineIdle(device.engine, left);
  }
}

/**
 * Admits `member` onto `device` via their identity link once per live `Device`
 * instance, matching the product's Add by Identity Link flow without repeating
 * already-verified admissions in the same world.
 */
export function createAdmitOnce(): (
  device: Device,
  member: User,
) => Promise<void> {
  const admittedByDevice = new WeakMap<Device, Set<string>>();
  return async (device, member) => {
    const admitted = admittedByDevice.get(device);
    if (admitted?.has(member.userId)) return;
    const link = await primary(member).sdk.userIdentities.createLink(
      "https://app.example.test",
    );
    await device.sdk.userIdentities.verifyLink(link);
    const next = admitted ?? new Set<string>();
    next.add(member.userId);
    admittedByDevice.set(device, next);
  };
}
