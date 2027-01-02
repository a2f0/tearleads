import type { Device } from "@tearleads/bob-and-alice/harness/device";
import { readText } from "@tearleads/bob-and-alice/harness/documentReads";
import type { World } from "@tearleads/bob-and-alice/harness/world";

function first(devices: readonly Device[], name: string): Device {
  const [device] = devices;
  if (!device) throw new Error(`${name} has no device`);
  return device;
}

/**
 * Alice and Bob in Alice's organization, with one document in a folder Alice
 * shares with Bob for writing, which Bob's device has already read.
 */
export async function sharedFolder(
  world: World,
  options?: {
    readonly persistentAlice?: boolean;
    readonly persistentBob?: boolean;
  },
) {
  const alice = await world.register("alice", {
    persistent: options?.persistentAlice,
  });
  const bob = await world.register("bob", {
    persistent: options?.persistentBob,
  });
  await world.addToOrganization(alice, bob);
  const folder = await world.createFolder(alice, world.root(alice), "Shared");
  const document = await world.createDocument(alice, folder, "seed\n");
  await world.shareWithUser(alice, folder, bob);
  const aliceDevice = first(alice.devices, "alice");
  const bobDevice = first(bob.devices, "bob");
  const seen = await readText(bobDevice, world.documentRef(document));
  if (seen !== "seed\n") throw new Error(`Bob read ${JSON.stringify(seen)}`);
  return { alice, bob, folder, document, aliceDevice, bobDevice };
}

function field(value: unknown, key: string): string {
  const found =
    typeof value === "object" && value !== null
      ? Reflect.get(value, key)
      : undefined;
  if (typeof found !== "string") throw new Error(`Expected incident ${key}`);
  return found;
}

/** An incident as `code operation`. */
export function describeIncident(incident: unknown): string {
  return `${field(incident, "code")} ${field(incident, "operation")}`;
}

/** Each security incident a device recorded, as `code operation`. */
export function incidentCodes(device: Device): string[] {
  return device.incidents.map(describeIncident);
}

/** The refusal codes a device's requests received, in order. */
export function refusalCodes(device: Device): string[] {
  return device.transport.history.flatMap(({ errorCode }) =>
    errorCode ? [errorCode] : [],
  );
}
