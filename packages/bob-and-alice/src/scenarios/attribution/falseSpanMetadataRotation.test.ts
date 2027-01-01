import { expect, test } from "bun:test";
import { readFolderName } from "../../harness/documentReads";
import { keepPersistentDeviceBacking } from "../../harness/engineDeviceStorage";
import { expectNoSecurityIncidents } from "../../harness/expectations";
import {
  openSharedFolderForBobAndCarol,
  useScenarioWorld,
} from "../scenarioSetup.testUtils";
import { queueAndSendForgedFolderRename } from "./falseSpan.testUtils";

keepPersistentDeviceBacking(
  "restarts an offline writer and forges queued metadata spans via SQL",
);

const scenario = useScenarioWorld();

// A folder's metadata holds a rename whose declared span claims operations no
// version holds. A reader that voided the forged rename still heals the
// folder's stale content-key bundle after a revoke via a sealed DEK-keyring
// content-key rotation, and fresh installs void the forged rename and read the
// honest post-rotation rename.
test("a folder whose metadata holds a false-span rename still rotates", async () => {
  const world = await scenario.create();
  const {
    alice,
    bobDevice: reader,
    carol,
    carolDevice: offline,
    folder,
  } = await openSharedFolderForBobAndCarol(world);
  await reader.holdFolder(folder.id);
  await offline.holdFolder(folder.id);
  expect(await readFolderName(reader, folder.id)).toBe("Shared");
  expect(await readFolderName(offline, folder.id)).toBe("Shared");

  await queueAndSendForgedFolderRename(
    world,
    carol,
    offline,
    folder.id,
    "Forged",
    (count) => expect(count).toBe(1),
  );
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
