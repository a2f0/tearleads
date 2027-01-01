import { expect, test } from "bun:test";
import {
  expectAccess,
  expectNoSecurityIncidents,
} from "../harness/expectations";
import { primary } from "../harness/world";
import {
  createTeamGroup,
  registerOrgMembers,
  useScenarioWorld,
} from "./scenarioSetup.testUtils";

const scenario = useScenarioWorld();

test("a direct grant keeps access after the overlapping group grant goes", async () => {
  const world = await scenario.create();
  const [alice, bob] = await registerOrgMembers(world, "alice", ["bob"]);

  const folder = await world.createFolder(alice, world.root(alice), "Shared");
  const document = await world.createDocument(
    alice,
    folder,
    "v1 before any share",
  );
  const team = await createTeamGroup(world, alice, [bob]);
  await world.shareWithGroup(alice, folder, team, "read");
  // Read access alone refuses an edit; a fresh install of the owner shows
  // only what the API committed.
  await world.editDocument(bob, document, "bob with read access only");
  await world.newDevice(alice);
  await expectAccess(world, document);
  await world.shareWithUser(alice, folder, bob);
  // With no realtime hints, refresh the folder's contents to learn the grant
  // before the original read-only editor can become writable.
  const bobDevice = primary(bob);
  await (await bobDevice.tree()).refresh();
  await bobDevice.sdk.containerContents.discoverContainerDocuments(folder.id);
  await world.editDocument(bob, document, "bob recovered write access");
  await expectAccess(world, document);

  const epochBefore = await world.keyEpoch(alice, folder);
  await world.removeFromGroup(alice, team, bob);
  expect(await world.keyEpoch(alice, folder)).toBeGreaterThan(epochBefore);
  await world.editDocument(alice, document, "v2 after bob left the group");
  await world.newDevice(bob);
  await expectAccess(world, document);

  await world.revoke(alice, folder, bob);
  await world.editDocument(
    alice,
    document,
    "v3 after bob lost the direct grant",
  );
  await world.newDevice(bob);
  await world.editDocument(bob, document, "bob after losing access");
  await world.newDevice(alice);
  await expectAccess(world, document);
  expectNoSecurityIncidents(world);
}, 180_000);
