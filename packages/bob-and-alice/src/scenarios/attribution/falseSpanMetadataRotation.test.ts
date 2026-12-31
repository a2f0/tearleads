import { afterEach, expect, test } from "bun:test";
import { readFolderName } from "../../harness/documentReads";
import { keepPersistentDeviceBacking } from "../../harness/engineDeviceStorage";
import { expectNoSecurityIncidents } from "../../harness/expectations";
import {
  encodeVersionVectorCounters,
  mergeVersionVectors,
} from "../../harness/versionVectors";
import { World } from "../../harness/world";

keepPersistentDeviceBacking(
  "restarts an offline writer and forges queued metadata spans via SQL",
);

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

// A folder's metadata holds a rename whose declared span claims operations no
// version holds. A reader that voided the forged rename still heals the
// folder's stale content-key bundle after a revoke via a sealed DEK-keyring
// content-key rotation, and fresh installs void the forged rename and read the
// honest post-rotation rename.
test("a folder whose metadata holds a false-span rename still rotates", async () => {
  world = await World.create();
  const alice = await world.register("alice");
  const bob = await world.register("bob");
  const carol = await world.register("carol");
  await world.addToOrganization(alice, bob);
  await world.addToOrganization(alice, carol);
  const folder = await world.createFolder(alice, world.root(alice), "Shared");
  await world.shareWithUser(alice, folder, bob);
  await world.shareWithUser(alice, folder, carol);
  const reader = bob.devices[0];
  const offline = carol.devices[0];
  if (!reader || !offline)
    throw new Error("Expected Bob's and Carol's devices");
  await reader.holdFolder(folder.id);
  await offline.holdFolder(folder.id);
  expect(await readFolderName(reader, folder.id)).toBe("Shared");
  expect(await readFolderName(offline, folder.id)).toBe("Shared");

  offline.setOnline(false);
  expect(
    await (await offline.tree()).renameContainer(folder.id, "Forged"),
  ).not.toBeNull();
  const liar = await world.restartDevice(carol, offline, false);
  expect(
    await liar.forgeQueuedUpdateSpans(
      ({ end, start }) => ({
        end: mergeVersionVectors([
          end,
          encodeVersionVectorCounters({ "4242": 7 }),
        ]),
        start,
      }),
      "container-metadata",
    ),
  ).toBe(1);
  liar.setOnline(true);
  await (await liar.tree()).refresh();
  await liar.idle();
  expect(await readFolderName(reader, folder.id)).toBe("Shared");

  // Removing the liar rotates the folder's key, so the next rename of the
  // folder heals the stale content-key bundle at a fresh epoch.
  await world.revoke(alice, folder, carol);
  expect(
    await (await reader.tree()).renameContainer(folder.id, "Bob's name"),
  ).not.toBeNull();
  await reader.idle();

  const fresh = await world.newDevice(alice);
  await fresh.holdFolder(folder.id);
  expect(await readFolderName(fresh, folder.id)).toBe("Bob's name");
  expectNoSecurityIncidents(world);
}, 240_000);
