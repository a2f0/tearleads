import type { Device } from "@tearleads/bob-and-alice/harness/device";
import type {
  Folder,
  Group,
  SharedDocument,
  User,
  World,
} from "@tearleads/bob-and-alice/harness/world";
import { ExpectedIncidents } from "./expectedIncidents";

export interface TrackedGroup {
  readonly group: Group;
  readonly members: Set<string>;
}

/** Everything a chaos run has made so far, by the names its operations use. */
export interface ChaosState {
  readonly world: World;
  readonly alice: User;
  /** Everyone but Alice, who owns the root that all folders are in. */
  readonly peers: readonly User[];
  readonly users: readonly User[];
  /** Everybody's own root, by user. An added device may not know it yet. */
  readonly rootIds: ReadonlyMap<string, string>;
  readonly folders: Map<string, Folder>;
  readonly groups: Map<string, TrackedGroup>;
  readonly documents: Map<string, SharedDocument>;
  /** What was deleted for good. Nothing else gets one of these names. */
  readonly purged: {
    readonly documents: Map<string, SharedDocument>;
    readonly folders: Map<string, Folder>;
  };
  /** Grants in force, by `grantKey`. */
  readonly directGrants: Set<string>;
  readonly groupGrants: Set<string>;
  readonly expectedIncidents: ExpectedIncidents;
  readonly cleanups: Array<() => void | Promise<void>>;
}

export const MAX_DEVICES_PER_USER = 2;

export function grantKey(folder: string, subject: string): string {
  return `${folder}:${subject}`;
}

/** Alice shares a folder with one note with Bob; Carol has nothing yet. */
export async function createChaosState(
  world: World,
  cleanups: Array<() => void | Promise<void>>,
): Promise<ChaosState> {
  const alice = await world.register("alice");
  const bob = await world.register("bob");
  const carol = await world.register("carol");
  await world.addToOrganization(alice, bob);
  await world.addToOrganization(alice, carol);
  const shared = await world.createFolder(alice, world.root(alice), "Shared");
  const aux = await world.createFolder(alice, world.root(alice), "Aux");
  const note = await world.createDocument(alice, shared, "seed-0\n");
  await world.shareWithUser(alice, shared, bob);
  const users = [alice, bob, carol];
  return {
    alice,
    cleanups,
    directGrants: new Set([grantKey(shared.name, bob.name)]),
    documents: new Map([["note-1", note]]),
    expectedIncidents: new ExpectedIncidents(),
    folders: new Map([
      [shared.name, shared],
      [aux.name, aux],
    ]),
    groupGrants: new Set(),
    groups: new Map(),
    peers: [bob, carol],
    purged: { documents: new Map(), folders: new Map() },
    rootIds: new Map(users.map((user) => [user.name, world.root(user).id])),
    users,
    world,
  };
}

/** The folders that `document` is in, or none if the run has no such note. */
export function placesOf(
  { documents, world }: ChaosState,
  document: string,
): readonly string[] {
  const note = documents.get(document);
  return note ? world.model.documentContainers(note.documentId) : [];
}

/** The install called `label` now, and whose it is. */
export function findDevice(
  state: ChaosState,
  label: string,
): { device: Device; user: User } | null {
  for (const user of state.users) {
    const device = user.devices.find((candidate) => candidate.label === label);
    if (device) return { device, user };
  }
  return null;
}

/** The same, for a label that `canApply` has checked. */
export function namedDevice(
  state: ChaosState,
  label: string,
): { device: Device; user: User } {
  const found = findDevice(state, label);
  if (!found) throw new Error(`The run has no device ${label}`);
  return found;
}

/** Whether `device` has no network. It keeps its user's edits until it has. */
export function isOffline(device: Device): boolean {
  return !device.sdk.network.online;
}

/** Every install that has no network now. */
export function offlineDevices({ users }: ChaosState): readonly Device[] {
  return users.flatMap(({ devices }) => devices).filter(isOffline);
}

/** Whether `device` can show `note`. Nobody can edit a note they never had. */
export async function canOpenNote(
  { world }: ChaosState,
  user: User,
  device: Device,
  { documentId }: SharedDocument,
): Promise<boolean> {
  if (!isOffline(device) && world.model.canRead(user.userId, documentId)) {
    return true;
  }
  return Boolean(
    await device.sdk.documents.findLocalIdByDocumentId(documentId),
  );
}

/** What `name` stands for. Callers ask only for what `canApply` has checked. */
export function named<Value>(
  values: ReadonlyMap<string, Value>,
  name: string,
): Value {
  const value = values.get(name);
  if (value === undefined) throw new Error(`The run has no ${name}`);
  return value;
}

export function namedUser(state: ChaosState, name: string): User {
  const user = state.users.find((candidate) => candidate.name === name);
  if (!user) throw new Error(`The run has no user ${name}`);
  return user;
}
