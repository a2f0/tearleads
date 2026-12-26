import { afterEach, expect, test } from "bun:test";
import type { Device } from "../harness/device";
import { readText } from "../harness/documentReads";
import { keepPersistentDeviceBacking } from "../harness/engineDeviceStorage";
import { expectNoSecurityIncidents } from "../harness/expectations";
import { until } from "../harness/until";
import { World } from "../harness/world";

keepPersistentDeviceBacking("restarts enrolled devices before removal");

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

const DIRECTORY = /\/organizations\/[^/]+\/read-model/u;

/** Whether `writer` has read a directory since it had sent `from` requests. */
function hasReadADirectory(writer: Device, from: number): boolean {
  const since = writer.transport.history.slice(from);
  return since.some((it) => it.status === 200 && DIRECTORY.test(it.path));
}

// `deviceRemovalDirectShare` shows that the removed device's key does not open the new one.
test.each(["online", "offline"])(
  "a device that is %s during a removal hears of it and gives the folder a new key with its next write",
  async (mode) => {
    const current = await World.create();
    world = current;
    const alice = await current.register("alice");
    const laptop = await current.restartDevice(alice);
    const phone = await current.restartDevice(
      alice,
      await current.newDevice(alice),
    );
    // Bob shares a folder with her by name.
    const bob = await current.register("bob");
    const [writer] = bob.devices;
    if (!writer) throw new Error("expected bob's device");
    await current.addToOrganization(bob, alice);
    const root = current.root(bob);
    const folder = await current.createFolder(bob, root, "For Alice");
    await current.shareWithUser(bob, folder, alice);
    await writer.idle();
    // An administrator's install also gives out new keys without a write, but first it has
    // to read the organization's policy.
    writer.transport.overrideResponses(
      ({ path }) => path.startsWith("/principals/organization/"),
      () => new Response("Unavailable", { status: 503 }),
    );
    const heardFrom = writer.transport.history.length;
    writer.setOnline(mode === "online");

    const phones = await phone.sdk.session.listSessions();
    const phoneId = phones.find(({ isCurrent }) => isCurrent)?.deviceId;
    if (!phoneId) throw new Error("expected the phone's device");
    const removal = await laptop.sdk.devices.remove(phoneId);
    expect(removal.status).toBe("removed");
    alice.devices.splice(alice.devices.indexOf(phone), 1);
    phone.dispose();
    if (mode === "online") {
      await until(
        () => hasReadADirectory(writer, heardFrom),
        "bob's device to read the directory after the removal",
      );
    }
    writer.setOnline(true);
    await writer.idle();

    const writtenFrom = writer.transport.history.length;
    const written = await current.createDocument(bob, folder, "after");
    const paths = writer.transport.history
      .slice(writtenFrom)
      .map(({ path }) => path);
    const devices = `/auth/device-states/${alice.userId}`;
    const [read, ...more] = paths.filter((path) => path.includes(devices));
    if (!read) throw writer.failure("did not read Alice's devices");
    expect(more).toEqual([]);
    const rekeyed = paths.indexOf(`/containers/${folder.id}/rekey`);
    expect(rekeyed).toBeGreaterThan(paths.indexOf(read));
    expect(paths.indexOf("/documents")).toBeGreaterThan(rekeyed);
    await until(
      async () =>
        (await readText(laptop, current.documentRef(written))) === "after",
      "the laptop to read what was written after the removal",
    );
    expectNoSecurityIncidents(current);
  },
  300_000,
);
