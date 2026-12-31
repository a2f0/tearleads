import { afterEach, expect, test } from "bun:test";
import {
  type DocumentStore,
  getOrganizationProfileDocumentLocalId,
  ORGANIZATION_PROFILE_DOCUMENT_KIND,
} from "@tearleads/client-sdk";
import {
  findEngineDocumentOwner,
  listEngineLocalOrganizations,
} from "@tearleads/client-sdk/engine-workflows";
import type { Device } from "../../harness/device";
import { expectNoSecurityIncidents } from "../../harness/expectations";
import { until } from "../../harness/until";
import { World } from "../../harness/world";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

function nameIn(store: DocumentStore): string | undefined {
  const { name } = store.getSnapshot().structuredFields;
  return name ?? undefined;
}

/**
 * Opens the organization's profile as Org Manager's editor does: the row that
 * the SDK says owns it, in the folder that holds it. The only request for it is
 * the listing that the app's bootstrap asks of its folder store after sign-in.
 */
async function openProfile(device: Device, documentId: string | null) {
  const folders = await device.tree();
  await folders.refreshRootLane({ includeActiveRootChildLane: true });
  const organizationId = device.organizationId;
  const preferredLocalId = getOrganizationProfileDocumentLocalId({
    organizationId,
  });
  const find = () =>
    findEngineDocumentOwner(device.engine, { documentId, preferredLocalId });
  await until(
    async () => (await find())?.title !== undefined,
    `${device.label} organization profile`,
  );
  const owner = await find();
  if (!owner) throw device.failure("The organization profile went missing");
  const store = device.sdk.documents.open({
    containerId: owner.containerId,
    documentId: owner.documentId,
    initialDocumentKind: ORGANIZATION_PROFILE_DOCUMENT_KIND,
    localId: owner.id,
  });
  await until(
    () => Boolean(nameIn(store)),
    `${device.label} organization name`,
  );
  return { owner, preferredLocalId, store };
}

async function profilePointer(device: Device): Promise<string> {
  const loaded = await device.sdk.organizations.loadDirectoryAndGroups();
  const documentId = loaded?.directory.profileDocumentId;
  if (!documentId) throw device.failure("The directory names no profile");
  return documentId;
}

// The device that registers holds its organization's profile under a local ID
// of its own making. Its user's next device, and a member's, get the profile
// from a folder listing and hold it under its remote ID. Every one of them
// shows the name, can tell it has the profile, and creates no second one.
test("every device of an organization opens the one profile", async () => {
  world = await World.create();
  const alice = await world.register("alice");
  const bob = await world.register("bob");
  await world.addToOrganization(alice, bob);
  const [laptop] = alice.devices;
  const [bobDevice] = bob.devices;
  if (!laptop || !bobDevice) throw new Error("Expected initial devices");
  const documentId = await profilePointer(laptop);
  const own = await openProfile(laptop, documentId);
  expect(own.owner.id).toBe(own.preferredLocalId);
  const name = nameIn(own.store);

  const phone = await world.newDevice(alice);
  for (const device of [phone, bobDevice]) {
    expect(await profilePointer(device)).toBe(documentId);
    const held = await openProfile(device, documentId);
    expect(held.owner.id).toBe(documentId);
    expect(nameIn(held.store)).toBe(name);
  }

  // Asked to make the profile that a directory does not name yet, the phone
  // finds the one it holds.
  const found = await openProfile(phone, null);
  expect(found.owner.id).toBe(documentId);
  await found.store.setStructuredFields(ORGANIZATION_PROFILE_DOCUMENT_KIND, {
    name: "Acme",
  });
  await until(() => nameIn(own.store) === "Acme", "the new name on the laptop");
  expect(
    phone.transport.history.filter(
      ({ method, path }) => method === "POST" && path === "/documents",
    ),
  ).toEqual([]);

  // The phone lists a second organization by name.
  const second = await laptop.sdk.session.createOrganization({
    organizationProfileName: "Second",
  });
  if (!second) throw laptop.failure("could not found the organization");
  const tree = await phone.tree();
  await until(async () => {
    await tree.refresh();
    const known = await listEngineLocalOrganizations(phone.engine);
    return known.some(
      ({ name, organizationId }) =>
        organizationId === second.organizationId && name === "Second",
    );
  }, "the second organization on the phone");
  expectNoSecurityIncidents(world);
}, 90_000);
